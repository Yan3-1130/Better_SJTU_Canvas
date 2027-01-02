"use strict";
// Strict endpoint allowlist, subscription validation, redaction, and Beijing Time formatting.
// Prevents SSRF / arbitrary forwarding and ensures secrets never leak to logs or reports.

const net = require("node:net");

const ALLOWED_PUSH_HOST_EXACT = new Set([
  "web.push.apple.com",
  "fcm.googleapis.com",
  "updates.push.services.mozilla.com"
]);

const ALLOWED_PUSH_HOST_SUFFIXES = [
  ".push.apple.com",
  ".push.services.mozilla.com",
  ".notify.windows.com"
];

const EVENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

function isAllowedPushHost(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/\.$/, "");
  if (!host || net.isIP(host)) return false;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return false;
  if (ALLOWED_PUSH_HOST_EXACT.has(host)) return true;
  for (const suffix of ALLOWED_PUSH_HOST_SUFFIXES) {
    if (host.endsWith(suffix) && host.length > suffix.length + 1) {
      return true;
    }
  }
  return false;
}

function validatePushEndpoint(rawEndpoint, options = {}) {
  const str = String(rawEndpoint || "").trim();
  if (!str || str.length > 2048) {
    return { ok: false, reason: "推送端点为空或长度超限" };
  }
  let parsed;
  try {
    parsed = new URL(str);
  } catch {
    return { ok: false, reason: "推送端点不是合法 URL" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "推送端点不得包含认证信息" };
  }

  // Test-only bypass for isolated local mock push servers (strictly opt-in via options).
  if (options.allowedTestOrigins && Array.isArray(options.allowedTestOrigins)) {
    if (options.allowedTestOrigins.includes(parsed.origin)) {
      return { ok: true, url: parsed.toString(), origin: parsed.origin, host: parsed.hostname, isTestOrigin: true };
    }
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "推送端点必须使用 HTTPS 协议" };
  }
  if (parsed.port && parsed.port !== "443") {
    return { ok: false, reason: "推送端点不得使用非标准端口" };
  }
  if (!isAllowedPushHost(parsed.hostname)) {
    return { ok: false, reason: "推送端点域名不在受信任的浏览器推送服务白名单内" };
  }
  if (!parsed.pathname || parsed.pathname === "/") {
    return { ok: false, reason: "推送端点缺少订阅路径" };
  }
  return { ok: true, url: parsed.toString(), origin: parsed.origin, host: parsed.hostname, isTestOrigin: false };
}

function decodeBase64UrlStrict(str) {
  if (typeof str !== "string" || !/^[A-Za-z0-9_-]+={0,2}$/.test(str)) return null;
  try {
    return Buffer.from(str, "base64url");
  } catch {
    return null;
  }
}

function validatePushSubscription(subscription, options = {}) {
  if (!subscription || typeof subscription !== "object") {
    return { ok: false, reason: "订阅对象无效" };
  }
  const ep = validatePushEndpoint(subscription.endpoint, options);
  if (!ep.ok) return ep;

  const keys = subscription.keys;
  if (!keys || typeof keys !== "object") {
    return { ok: false, reason: "订阅缺少加密密钥 (keys)" };
  }
  const p256dh = decodeBase64UrlStrict(keys.p256dh);
  if (!p256dh || p256dh.length !== 65 || p256dh[0] !== 0x04) {
    return { ok: false, reason: "订阅 p256dh 公钥格式无效" };
  }
  const auth = decodeBase64UrlStrict(keys.auth);
  if (!auth || auth.length !== 16) {
    return { ok: false, reason: "订阅 auth 密钥长度无效" };
  }
  return {
    ok: true,
    endpointInfo: ep,
    subscription: {
      endpoint: ep.url,
      expirationTime: subscription.expirationTime ?? null,
      keys: {
        p256dh: p256dh.toString("base64url"),
        auth: auth.toString("base64url")
      }
    }
  };
}

function validateRelayUrl(rawUrl, options = {}) {
  const str = String(rawUrl || "").trim().replace(/\/+$/, "");
  if (!str) return { ok: false, reason: "配对中继地址为空" };
  let parsed;
  try {
    parsed = new URL(str);
  } catch {
    return { ok: false, reason: "配对中继地址不是合法 URL" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "配对中继地址不得包含认证信息" };
  }
  const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1";
  if (parsed.protocol !== "https:" && !(options.allowLocalHttp && parsed.protocol === "http:" && isLoopback)) {
    return { ok: false, reason: "配对中继地址必须使用 HTTPS" };
  }
  return { ok: true, url: parsed.toString().replace(/\/+$/, ""), origin: parsed.origin };
}

function validateEventId(raw) {
  const s = String(raw || "").trim();
  if (!EVENT_ID_RE.test(s)) {
    throw new Error("事件编号格式无效，只允许 1-64 位字母、数字、下划线或连字符");
  }
  return s;
}

function validateDeviceId(raw) {
  const s = String(raw || "").trim();
  if (!DEVICE_ID_RE.test(s)) {
    throw new Error("设备编号格式无效");
  }
  return s;
}

function sanitizeLabel(raw, maxLen = 48) {
  const s = String(raw || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!s) return "未命名设备";
  return s.length > maxLen ? s.slice(0, maxLen - 1) + "…" : s;
}

function redactEndpoint(rawEndpoint) {
  try {
    const u = new URL(String(rawEndpoint || ""));
    return u.origin + "/[REDACTED]";
  } catch {
    return "[INVALID_ENDPOINT]";
  }
}

function redactDeviceSummary(device) {
  if (!device || typeof device !== "object") return null;
  return {
    deviceId: device.deviceId,
    label: device.label,
    confirmCode: device.confirmCode || null,
    status: device.status,
    endpointHost: device.subscription?.endpoint ? redactEndpoint(device.subscription.endpoint) : null,
    pairedAt: device.pairedAt ? formatBeijingTime(device.pairedAt) : null,
    revokedAt: device.revokedAt ? formatBeijingTime(device.revokedAt) : null,
    lastSuccessAt: device.lastSuccessAt ? formatBeijingTime(device.lastSuccessAt) : null,
    lastError: device.lastError || null
  };
}

function formatBeijingTime(ms = Date.now()) {
  const shifted = new Date(Number(ms) + 8 * 3600 * 1000);
  const pad = n => String(n).padStart(2, "0");
  return (
    shifted.getUTCFullYear() + "-" +
    pad(shifted.getUTCMonth() + 1) + "-" +
    pad(shifted.getUTCDate()) + " " +
    pad(shifted.getUTCHours()) + ":" +
    pad(shifted.getUTCMinutes()) + ":" +
    pad(shifted.getUTCSeconds()) + " (北京时间)"
  );
}

function formatBeijingCompactId(ms = Date.now()) {
  const shifted = new Date(Number(ms) + 8 * 3600 * 1000);
  const pad = n => String(n).padStart(2, "0");
  return (
    shifted.getUTCFullYear() +
    pad(shifted.getUTCMonth() + 1) +
    pad(shifted.getUTCDate()) + "-" +
    pad(shifted.getUTCHours()) +
    pad(shifted.getUTCMinutes()) +
    pad(shifted.getUTCSeconds())
  );
}

module.exports = {
  ALLOWED_PUSH_HOST_EXACT,
  ALLOWED_PUSH_HOST_SUFFIXES,
  isAllowedPushHost,
  validatePushEndpoint,
  validatePushSubscription,
  validateRelayUrl,
  validateEventId,
  validateDeviceId,
  sanitizeLabel,
  redactEndpoint,
  redactDeviceSummary,
  formatBeijingTime,
  formatBeijingCompactId
};
