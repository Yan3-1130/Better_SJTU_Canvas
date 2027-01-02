"use strict";
// Isolated local state store for F2 Web Push verification.
// Completely separate from collector/store.cjs personal-state.json so daily daemon data is untouched.
// Stores VAPID keypair, paired devices, consumed pairing session IDs, and per-(eventId, deviceId) delivery ledger.

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { generateVapidKeyPair } = require("./pairing-crypto.cjs");
const { sanitizeLabel, validateDeviceId, validatePushSubscription } = require("./validation.cjs");

const DEFAULT_VAPID_SUBJECT = "https://github.com/Yan3-1130/Better_SJTU_Canvas";
const STATE_FILE_NAME = "state.json";
const MAX_CONSUMED_SESSIONS = 500;
const MAX_DELIVERIES = 1000;

function resolveF2StateDir(options = {}) {
  if (options.stateDir) return path.resolve(options.stateDir);
  if (process.env.CAMPUS_F2_STATE_DIR) return path.resolve(process.env.CAMPUS_F2_STATE_DIR);
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return path.join(localAppData, "CampusTimeline", "f2-push");
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = filePath + "." + process.pid + "." + Date.now() + ".tmp";
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

function emptyState(now) {
  return {
    version: 1,
    createdAt: now,
    updatedAt: now,
    vapid: null,
    devices: {},
    consumedSessions: [],
    deliveries: {}
  };
}

function createF2Store(options = {}) {
  const stateDir = resolveF2StateDir(options);
  const filePath = path.join(stateDir, STATE_FILE_NAME);
  const nowFn = typeof options.nowFn === "function" ? options.nowFn : () => Date.now();

  function load() {
    if (!fs.existsSync(filePath)) {
      return emptyState(nowFn());
    }
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || parsed.version !== 1) {
      throw new Error("F2 状态文件版本不支持或已损坏");
    }
    parsed.devices = parsed.devices && typeof parsed.devices === "object" ? parsed.devices : {};
    parsed.consumedSessions = Array.isArray(parsed.consumedSessions) ? parsed.consumedSessions : [];
    parsed.deliveries = parsed.deliveries && typeof parsed.deliveries === "object" ? parsed.deliveries : {};
    return parsed;
  }

  function save(state) {
    state.updatedAt = nowFn();
    if (state.consumedSessions.length > MAX_CONSUMED_SESSIONS) {
      state.consumedSessions = state.consumedSessions.slice(-MAX_CONSUMED_SESSIONS);
    }
    const keys = Object.keys(state.deliveries);
    if (keys.length > MAX_DELIVERIES) {
      const sorted = keys.sort((a, b) => (state.deliveries[a].lastAttemptAt || 0) - (state.deliveries[b].lastAttemptAt || 0));
      for (const k of sorted.slice(0, keys.length - MAX_DELIVERIES)) {
        delete state.deliveries[k];
      }
    }
    writeJsonAtomic(filePath, state);
    return state;
  }

  function ensureVapid(subject = DEFAULT_VAPID_SUBJECT) {
    const state = load();
    if (state.vapid && state.vapid.publicKey && state.vapid.privateKey) {
      if (!state.vapid.subject || state.vapid.subject.endsWith(".invalid")) {
        state.vapid.subject = String(subject || DEFAULT_VAPID_SUBJECT);
        save(state);
      }
      return state.vapid;
    }
    const pair = generateVapidKeyPair();
    state.vapid = {
      subject: String(subject || DEFAULT_VAPID_SUBJECT),
      publicKey: pair.publicKey,
      privateKey: pair.privateKey,
      createdAt: nowFn()
    };
    save(state);
    return state.vapid;
  }

  function isSessionConsumed(sessionId) {
    const state = load();
    return state.consumedSessions.includes(sessionId);
  }

  function registerPairedDevice({ sessionId, deviceId, label, confirmCode, subscription }, validationOptions = {}) {
    const state = load();
    if (sessionId && state.consumedSessions.includes(sessionId)) {
      throw new Error("该配对会话已使用过，拒绝重放");
    }
    const cleanDeviceId = validateDeviceId(deviceId);
    const validated = validatePushSubscription(subscription, validationOptions);
    if (!validated.ok) {
      throw new Error("推送订阅校验失败：" + validated.reason);
    }
    const now = nowFn();
    const record = {
      deviceId: cleanDeviceId,
      label: sanitizeLabel(label || "iPhone PWA"),
      confirmCode: String(confirmCode || "").slice(0, 8) || null,
      status: "active",
      pairedAt: now,
      revokedAt: null,
      lastSuccessAt: null,
      lastError: null,
      subscription: validated.subscription
    };
    state.devices[cleanDeviceId] = record;
    if (sessionId) {
      state.consumedSessions.push(sessionId);
    }
    save(state);
    return structuredClone(record);
  }

  function getDevice(deviceId) {
    const state = load();
    const d = state.devices[deviceId];
    return d ? structuredClone(d) : null;
  }

  function listDevices() {
    const state = load();
    return Object.values(state.devices)
      .sort((a, b) => (b.pairedAt || 0) - (a.pairedAt || 0))
      .map(d => structuredClone(d));
  }

  function revokeDevice(deviceId) {
    const state = load();
    const existing = state.devices[deviceId];
    if (!existing) return null;
    existing.status = "revoked";
    existing.revokedAt = nowFn();
    // Scrub sensitive push subscription keys immediately on revocation.
    existing.subscription = null;
    save(state);
    return structuredClone(existing);
  }

  function markDeviceInvalid(deviceId, reason) {
    const state = load();
    const existing = state.devices[deviceId];
    if (!existing) return null;
    existing.status = "invalid_subscription";
    existing.lastError = String(reason || "推送订阅已失效，请重新配对");
    existing.subscription = null;
    save(state);
    return structuredClone(existing);
  }

  function markDeviceSuccess(deviceId) {
    const state = load();
    const existing = state.devices[deviceId];
    if (!existing) return null;
    existing.lastSuccessAt = nowFn();
    existing.lastError = null;
    save(state);
    return structuredClone(existing);
  }

  function markDeviceTransientError(deviceId, reason) {
    const state = load();
    const existing = state.devices[deviceId];
    if (!existing) return null;
    existing.lastError = String(reason || "临时投递失败");
    save(state);
    return structuredClone(existing);
  }

  function deliveryKey(eventId, deviceId) {
    return `${eventId}::${deviceId}`;
  }

  function getDelivery(eventId, deviceId) {
    const state = load();
    const entry = state.deliveries[deliveryKey(eventId, deviceId)];
    return entry ? structuredClone(entry) : null;
  }

  function recordDelivery(eventId, deviceId, patch) {
    const state = load();
    const key = deliveryKey(eventId, deviceId);
    const now = nowFn();
    const prev = state.deliveries[key] || {
      eventId,
      deviceId,
      status: "pending",
      attempts: 0,
      firstAttemptAt: now,
      lastAttemptAt: now,
      acceptedAt: null,
      httpStatus: null,
      retryable: false,
      lastError: null
    };
    const next = {
      ...prev,
      ...patch,
      eventId,
      deviceId,
      lastAttemptAt: now
    };
    state.deliveries[key] = next;
    save(state);
    return structuredClone(next);
  }

  function listDeliveries(limit = 50) {
    const state = load();
    return Object.values(state.deliveries)
      .sort((a, b) => (b.lastAttemptAt || 0) - (a.lastAttemptAt || 0))
      .slice(0, limit)
      .map(d => structuredClone(d));
  }

  function resetAll({ keepVapid = false } = {}) {
    const now = nowFn();
    if (keepVapid && fs.existsSync(filePath)) {
      const old = load();
      const fresh = emptyState(now);
      fresh.vapid = old.vapid;
      save(fresh);
      return;
    }
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  }

  return {
    stateDir,
    filePath,
    load,
    ensureVapid,
    isSessionConsumed,
    registerPairedDevice,
    getDevice,
    listDevices,
    revokeDevice,
    markDeviceInvalid,
    markDeviceSuccess,
    markDeviceTransientError,
    getDelivery,
    recordDelivery,
    listDeliveries,
    resetAll
  };
}

module.exports = {
  DEFAULT_VAPID_SUBJECT,
  resolveF2StateDir,
  createF2Store
};
