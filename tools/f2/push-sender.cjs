"use strict";
// Computer-side Web Push sender for F2.
// Uses mature `web-push` library (RFC 8291 aes128gcm + RFC 8292 VAPID ES256) with strict endpoint allowlist,
// revocation enforcement, per-(eventId, deviceId) idempotency, and explicit failure classification.
// Distinguishes push service HTTP acceptance from confirmed human visibility on the phone.

const crypto = require("node:crypto");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const {
  validatePushSubscription,
  validateEventId,
  redactEndpoint,
  formatBeijingTime,
  formatBeijingCompactId
} = require("./validation.cjs");

const DEFAULT_SYNTHETIC_TEMPLATE = Object.freeze({
  appName: "校园时间轴",
  course: "高等数学",
  taskTitle: "第十二章积分练习",
  title: "高等数学 · 作业即将截止",
  body: "第十二章积分练习将在今晚 23:59 截止，剩余 2 小时，尚未完成。",
  deadlineText: "今晚 23:59（北京时间）",
  remainingText: "剩余 2 小时",
  statusText: "尚未完成",
  sourceLabel: "合成测试提醒（非真实课程）"
});

function buildSyntheticEvent(overrides = {}, nowMs = Date.now()) {
  const rand = crypto.randomBytes(2).toString("hex");
  const eventId = validateEventId(overrides.eventId || `f2-test-${formatBeijingCompactId(nowMs)}-${rand}`);
  const title = String(overrides.title || DEFAULT_SYNTHETIC_TEMPLATE.title).trim().slice(0, 80);
  const body = String(overrides.body || DEFAULT_SYNTHETIC_TEMPLATE.body).trim().slice(0, 180);
  return {
    schemaVersion: 1,
    isSynthetic: true,
    eventId,
    appName: DEFAULT_SYNTHETIC_TEMPLATE.appName,
    course: String(overrides.course || DEFAULT_SYNTHETIC_TEMPLATE.course).trim().slice(0, 48),
    taskTitle: String(overrides.taskTitle || DEFAULT_SYNTHETIC_TEMPLATE.taskTitle).trim().slice(0, 80),
    title,
    body,
    deadlineText: String(overrides.deadlineText || DEFAULT_SYNTHETIC_TEMPLATE.deadlineText).trim().slice(0, 64),
    remainingText: String(overrides.remainingText || DEFAULT_SYNTHETIC_TEMPLATE.remainingText).trim().slice(0, 32),
    statusText: String(overrides.statusText || DEFAULT_SYNTHETIC_TEMPLATE.statusText).trim().slice(0, 32),
    sourceLabel: DEFAULT_SYNTHETIC_TEMPLATE.sourceLabel,
    sentAtMs: nowMs,
    sentAtBjt: formatBeijingTime(nowMs)
  };
}

function sanitizeServiceBody(raw) {
  return String(raw || "")
    .replace(/https?:\/\/[^\s"']+/gi, "[URL]")
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .slice(0, 140);
}

function classifyPushError(err) {
  const status = Number(err?.statusCode || err?.status || 0);
  const retryAfterHeader = err?.headers?.["retry-after"] || err?.headers?.["Retry-After"] || null;
  const retryAfterSeconds = retryAfterHeader && /^\d+$/.test(String(retryAfterHeader).trim())
    ? Number(retryAfterHeader)
    : null;
  const bodySnippet = sanitizeServiceBody(err?.body);

  if (status === 404 || status === 410) {
    return {
      outcome: "subscription_invalid",
      httpStatus: status,
      retryable: false,
      invalidateSubscription: true,
      retryAfterSeconds: null,
      reason: `推送服务返回 HTTP ${status}，该设备订阅已失效或已被移除，需要重新配对` + (bodySnippet ? `（${bodySnippet}）` : "")
    };
  }
  if (status === 403 || status === 401) {
    const isKeyMismatch = /mismatch|vapidpk|unregistered/i.test(bodySnippet);
    return {
      outcome: isKeyMismatch ? "subscription_invalid" : "vapid_auth_error",
      httpStatus: status,
      retryable: false,
      invalidateSubscription: isKeyMismatch,
      retryAfterSeconds: null,
      reason: isKeyMismatch
        ? `推送服务返回 HTTP ${status}（VAPID 公钥与订阅不匹配），需要重新配对` + (bodySnippet ? `（${bodySnippet}）` : "")
        : `推送服务返回 HTTP ${status}（VAPID 身份认证或 subject 被拒绝，已保留订阅以便排查）` + (bodySnippet ? `（${bodySnippet}）` : "")
    };
  }
  if (status === 429 || (status >= 500 && status <= 599)) {
    return {
      outcome: "transient_failed",
      httpStatus: status,
      retryable: true,
      invalidateSubscription: false,
      retryAfterSeconds,
      reason: `推送服务临时不可用（HTTP ${status}），可退避重试` + (bodySnippet ? `（${bodySnippet}）` : "")
    };
  }
  if (status >= 400 && status < 500) {
    return {
      outcome: "permanent_error",
      httpStatus: status,
      retryable: false,
      invalidateSubscription: false,
      retryAfterSeconds: null,
      reason: `推送请求被拒绝（HTTP ${status}）：${bodySnippet || String(err?.message || "").slice(0, 120)}`
    };
  }
  return {
    outcome: "transient_failed",
    httpStatus: null,
    retryable: true,
    invalidateSubscription: false,
    retryAfterSeconds: null,
    reason: `网络或传输层异常：${String(err?.code || err?.message || "未知错误").slice(0, 160)}`
  };
}

let cachedWebPush = null;
async function loadMatureWebPush() {
  if (cachedWebPush) return cachedWebPush;
  const entry = path.resolve(__dirname, "node_modules", "web-push", "src", "index.js");
  try {
    const mod = await import(pathToFileURL(entry).href);
    cachedWebPush = mod.default || mod;
    return cachedWebPush;
  } catch (err) {
    throw new Error(
      "未安装 F2 推送依赖 web-push。请先在仓库根目录执行：npm --prefix tools/f2 ci --ignore-scripts\n" +
      "原始错误：" + err.message
    );
  }
}

function makePushTopic(eventId) {
  // RFC 8030 Topic header: up to 32 URL-safe base64 characters.
  const clean = String(eventId || "").replace(/[^A-Za-z0-9_-]/g, "");
  if (clean.length <= 32 && clean.length >= 1) return clean;
  return crypto.createHash("sha256").update(String(eventId || "")).digest("base64url").slice(0, 32);
}

function createWebPushTransport(options = {}) {
  const proxy = options.proxy || process.env.CAMPUS_F2_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy || undefined;
  return {
    name: "web-push",
    async send({ subscription, payloadJson, vapid, ttlSeconds, urgency, topic, timeoutMs }) {
      const webpush = options.webpushModule || await loadMatureWebPush();
      const sendOptions = {
        vapidDetails: {
          subject: vapid.subject,
          publicKey: vapid.publicKey,
          privateKey: vapid.privateKey
        },
        TTL: ttlSeconds,
        urgency: urgency || "high",
        topic,
        contentEncoding: "aes128gcm",
        timeout: timeoutMs || 15000
      };
      if (proxy) {
        sendOptions.proxy = proxy;
      }
      const res = await webpush.sendNotification(subscription, payloadJson, sendOptions);
      return {
        statusCode: Number(res?.statusCode || 201),
        headers: res?.headers || {}
      };
    }
  };
}

async function sendToDevice({ store, deviceId, event, transport, validationOptions = {}, ttlSeconds = 3600, urgency = "high", nowFn = () => Date.now() }) {
  const eventId = validateEventId(event.eventId);
  const device = store.getDevice(deviceId);
  if (!device) {
    return {
      ok: false,
      eventId,
      deviceId,
      outcome: "device_not_found",
      pushServiceAccepted: false,
      deviceVisible: "not_sent",
      retryable: false,
      reason: "找不到指定设备"
    };
  }
  if (device.status === "revoked") {
    store.recordDelivery(eventId, deviceId, {
      status: "skipped_revoked",
      retryable: false,
      lastError: "设备已解除配对，停止投递"
    });
    return {
      ok: false,
      eventId,
      deviceId,
      deviceLabel: device.label,
      outcome: "skipped_revoked",
      pushServiceAccepted: false,
      deviceVisible: "not_sent",
      retryable: false,
      reason: "设备已解除配对，拒绝发送"
    };
  }
  if (device.status !== "active" || !device.subscription) {
    store.recordDelivery(eventId, deviceId, {
      status: "subscription_invalid",
      retryable: false,
      lastError: "设备订阅已失效，请重新配对"
    });
    return {
      ok: false,
      eventId,
      deviceId,
      deviceLabel: device.label,
      outcome: "subscription_invalid",
      pushServiceAccepted: false,
      deviceVisible: "not_sent",
      retryable: false,
      reason: "设备订阅已失效，请重新配对"
    };
  }

  // Idempotency guard: prevent duplicate send for the same (eventId, deviceId) once accepted by Push Service.
  const existingDelivery = store.getDelivery(eventId, deviceId);
  if (existingDelivery && existingDelivery.status === "accepted") {
    return {
      ok: true,
      duplicateSkipped: true,
      eventId,
      deviceId,
      deviceLabel: device.label,
      outcome: "skipped_duplicate",
      pushServiceAccepted: true,
      deviceVisible: "unverified_until_user_confirms",
      retryable: false,
      acceptedAt: existingDelivery.acceptedAt,
      reason: "该事件已向此设备成功受理过，已跳过重复发送"
    };
  }

  // Re-validate endpoint allowlist before EVERY outbound network call.
  const checked = validatePushSubscription(device.subscription, validationOptions);
  if (!checked.ok) {
    store.markDeviceInvalid(deviceId, checked.reason);
    store.recordDelivery(eventId, deviceId, {
      status: "subscription_invalid",
      retryable: false,
      lastError: checked.reason
    });
    return {
      ok: false,
      eventId,
      deviceId,
      deviceLabel: device.label,
      outcome: "subscription_invalid",
      pushServiceAccepted: false,
      deviceVisible: "not_sent",
      retryable: false,
      reason: "订阅端点安全校验未通过：" + checked.reason
    };
  }

  const vapid = store.ensureVapid();
  const payloadJson = JSON.stringify(event);
  if (Buffer.byteLength(payloadJson, "utf8") > 3500) {
    return {
      ok: false,
      eventId,
      deviceId,
      deviceLabel: device.label,
      outcome: "permanent_error",
      pushServiceAccepted: false,
      deviceVisible: "not_sent",
      retryable: false,
      reason: "推送消息体超出安全大小上限（3500 字节）"
    };
  }

  const attempts = (existingDelivery?.attempts || 0) + 1;
  const sender = transport || createWebPushTransport();
  const endpointRedacted = redactEndpoint(checked.subscription.endpoint);

  try {
    const res = await sender.send({
      subscription: checked.subscription,
      payloadJson,
      vapid,
      ttlSeconds,
      urgency,
      topic: makePushTopic(eventId)
    });
    const now = nowFn();
    store.markDeviceSuccess(deviceId);
    store.recordDelivery(eventId, deviceId, {
      status: "accepted",
      attempts,
      acceptedAt: now,
      httpStatus: res.statusCode,
      retryable: false,
      lastError: null
    });
    return {
      ok: true,
      eventId,
      deviceId,
      deviceLabel: device.label,
      endpointHost: endpointRedacted,
      outcome: "accepted",
      httpStatus: res.statusCode,
      sentAtBjt: formatBeijingTime(now),
      pushServiceAccepted: true,
      deviceVisible: "unverified_until_user_confirms",
      retryable: false
    };
  } catch (err) {
    const classified = classifyPushError(err);
    if (classified.invalidateSubscription) {
      store.markDeviceInvalid(deviceId, classified.reason);
    } else if (classified.retryable) {
      store.markDeviceTransientError(deviceId, classified.reason);
    }
    store.recordDelivery(eventId, deviceId, {
      status: classified.outcome,
      attempts,
      httpStatus: classified.httpStatus,
      retryable: classified.retryable,
      lastError: classified.reason
    });
    return {
      ok: false,
      eventId,
      deviceId,
      deviceLabel: device.label,
      endpointHost: endpointRedacted,
      outcome: classified.outcome,
      httpStatus: classified.httpStatus,
      retryable: classified.retryable,
      retryAfterSeconds: classified.retryAfterSeconds,
      pushServiceAccepted: false,
      deviceVisible: "not_sent",
      reason: classified.reason
    };
  }
}

async function sendSyntheticEvent({ store, deviceId = null, eventOverrides = {}, transport, validationOptions = {}, ttlSeconds = 3600, urgency = "high", nowFn = () => Date.now() }) {
  const event = buildSyntheticEvent(eventOverrides, nowFn());
  const targetIds = deviceId
    ? [deviceId]
    : store.listDevices().filter(d => d.status === "active").map(d => d.deviceId);

  if (!targetIds.length) {
    return {
      ok: false,
      event,
      results: [],
      reason: "当前没有已激活的配对设备"
    };
  }

  const results = [];
  for (const id of targetIds) {
    const r = await sendToDevice({
      store,
      deviceId: id,
      event,
      transport,
      validationOptions,
      ttlSeconds,
      urgency,
      nowFn
    });
    results.push(r);
  }
  return {
    ok: results.some(r => r.ok),
    event,
    results
  };
}

module.exports = {
  DEFAULT_SYNTHETIC_TEMPLATE,
  buildSyntheticEvent,
  classifyPushError,
  makePushTopic,
  loadMatureWebPush,
  createWebPushTransport,
  sendToDevice,
  sendSyntheticEvent
};
