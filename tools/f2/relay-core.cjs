"use strict";
// Zero-knowledge, single-use, short-TTL pairing relay state machine.
// Stores ONLY opaque AES-256-GCM ciphertexts keyed by SHA-256 sessionId; never sees plaintext keys or subscriptions.
// Shared core usable by both local Node HTTP server (relay-server.cjs) and stateless serverless deployments.

const crypto = require("node:crypto");

const SESSION_ID_RE = /^[a-f0-9]{32}$/;
const CLAIM_HASH_RE = /^[a-f0-9]{64}$/;
const MIN_TTL_SECONDS = 30;
const MAX_TTL_SECONDS = 900;
const DEFAULT_TTL_SECONDS = 600;
const MAX_SESSIONS = 200;
const MAX_ENVELOPE_BYTES = 8192;
const MAX_OFFER_FAILS_PER_IP = 15;
const FAIL_WINDOW_MS = 10 * 60 * 1000;

function isValidEnvelope(env) {
  if (!env || typeof env !== "object") return false;
  if (env.v !== 1 || typeof env.iv !== "string" || typeof env.ct !== "string") return false;
  if (env.iv.length < 12 || env.iv.length > 64) return false;
  if (env.ct.length < 24 || env.ct.length > MAX_ENVELOPE_BYTES) return false;
  return /^[A-Za-z0-9_-]+$/.test(env.iv) && /^[A-Za-z0-9_-]+$/.test(env.ct);
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function hashClaimToken(token) {
  return crypto.createHash("sha256").update(String(token || ""), "utf8").digest("hex");
}

function createRelayCore(options = {}) {
  const nowFn = typeof options.nowFn === "function" ? options.nowFn : () => Date.now();
  const maxSessions = Number.isInteger(options.maxSessions) ? options.maxSessions : MAX_SESSIONS;
  const sessions = new Map();
  const failTracker = new Map();

  function sweep() {
    const now = nowFn();
    for (const [id, s] of sessions.entries()) {
      if (s.expiresAt <= now) {
        sessions.delete(id);
      }
    }
    for (const [ip, rec] of failTracker.entries()) {
      if (rec.resetAt <= now) {
        failTracker.delete(ip);
      }
    }
  }

  function isRateLimited(clientKey) {
    const now = nowFn();
    const rec = failTracker.get(clientKey);
    if (!rec || rec.resetAt <= now) return false;
    return rec.count >= MAX_OFFER_FAILS_PER_IP;
  }

  function noteFailure(clientKey) {
    const now = nowFn();
    const rec = failTracker.get(clientKey);
    if (!rec || rec.resetAt <= now) {
      failTracker.set(clientKey, { count: 1, resetAt: now + FAIL_WINDOW_MS });
    } else {
      rec.count += 1;
    }
  }

  function createSession(body) {
    sweep();
    if (!body || typeof body !== "object") {
      return { status: 400, body: { ok: false, code: "INVALID_BODY", message: "请求体无效" } };
    }
    const { sessionId, claimTokenHash, offerCiphertext, ttlSeconds } = body;
    if (!SESSION_ID_RE.test(String(sessionId || ""))) {
      return { status: 400, body: { ok: false, code: "INVALID_SESSION_ID", message: "sessionId 格式无效" } };
    }
    if (!CLAIM_HASH_RE.test(String(claimTokenHash || ""))) {
      return { status: 400, body: { ok: false, code: "INVALID_CLAIM_HASH", message: "claimTokenHash 格式无效" } };
    }
    if (!isValidEnvelope(offerCiphertext)) {
      return { status: 400, body: { ok: false, code: "INVALID_OFFER", message: "加密配对信封无效" } };
    }
    if (sessions.has(sessionId)) {
      return { status: 409, body: { ok: false, code: "SESSION_EXISTS", message: "配对会话已存在" } };
    }
    if (sessions.size >= maxSessions) {
      return { status: 503, body: { ok: false, code: "RELAY_FULL", message: "临时配对队列已满，请稍后再试" } };
    }
    const ttl = Math.max(
      MIN_TTL_SECONDS,
      Math.min(MAX_TTL_SECONDS, Number.isFinite(ttlSeconds) ? Math.floor(ttlSeconds) : DEFAULT_TTL_SECONDS)
    );
    const now = nowFn();
    const expiresAt = now + ttl * 1000;
    sessions.set(sessionId, {
      sessionId,
      claimTokenHash,
      offerCiphertext,
      replyCiphertext: null,
      status: "pending",
      createdAt: now,
      expiresAt,
      offerReads: 0
    });
    return {
      status: 201,
      body: { ok: true, sessionId, expiresAt, ttlSeconds: ttl }
    };
  }

  function getOffer(sessionId, clientKey = "unknown") {
    sweep();
    if (isRateLimited(clientKey)) {
      return { status: 429, body: { ok: false, code: "RATE_LIMITED", message: "尝试次数过多，请稍后再试" } };
    }
    if (!SESSION_ID_RE.test(String(sessionId || ""))) {
      noteFailure(clientKey);
      return { status: 400, body: { ok: false, code: "INVALID_SESSION_ID", message: "配对会话编号无效" } };
    }
    const s = sessions.get(sessionId);
    if (!s) {
      noteFailure(clientKey);
      return { status: 404, body: { ok: false, code: "NOT_FOUND_OR_EXPIRED", message: "配对码不存在或已过期" } };
    }
    if (s.status !== "pending") {
      return { status: 409, body: { ok: false, code: "ALREADY_USED", message: "该配对码已被使用，请重新生成" } };
    }
    s.offerReads += 1;
    return {
      status: 200,
      body: {
        ok: true,
        sessionId: s.sessionId,
        offerCiphertext: s.offerCiphertext,
        expiresAt: s.expiresAt
      }
    };
  }

  function completeSession(body, clientKey = "unknown") {
    sweep();
    if (isRateLimited(clientKey)) {
      return { status: 429, body: { ok: false, code: "RATE_LIMITED", message: "尝试次数过多，请稍后再试" } };
    }
    if (!body || typeof body !== "object") {
      return { status: 400, body: { ok: false, code: "INVALID_BODY", message: "请求体无效" } };
    }
    const { sessionId, replyCiphertext } = body;
    if (!SESSION_ID_RE.test(String(sessionId || ""))) {
      noteFailure(clientKey);
      return { status: 400, body: { ok: false, code: "INVALID_SESSION_ID", message: "配对会话编号无效" } };
    }
    if (!isValidEnvelope(replyCiphertext)) {
      return { status: 400, body: { ok: false, code: "INVALID_REPLY", message: "加密回传信封无效" } };
    }
    const s = sessions.get(sessionId);
    if (!s) {
      noteFailure(clientKey);
      return { status: 404, body: { ok: false, code: "NOT_FOUND_OR_EXPIRED", message: "配对会话不存在或已过期" } };
    }
    if (s.status !== "pending") {
      return { status: 409, body: { ok: false, code: "ALREADY_COMPLETED", message: "该配对码已被使用，拒绝重复提交" } };
    }
    s.replyCiphertext = replyCiphertext;
    s.status = "completed";
    s.completedAt = nowFn();
    return {
      status: 200,
      body: { ok: true, status: "completed" }
    };
  }

  function pollSession(body) {
    sweep();
    if (!body || typeof body !== "object") {
      return { status: 400, body: { ok: false, code: "INVALID_BODY", message: "请求体无效" } };
    }
    const { sessionId, claimToken } = body;
    if (!SESSION_ID_RE.test(String(sessionId || "")) || typeof claimToken !== "string" || claimToken.length < 16) {
      return { status: 400, body: { ok: false, code: "INVALID_PARAMS", message: "轮询参数无效" } };
    }
    const s = sessions.get(sessionId);
    if (!s) {
      return { status: 404, body: { ok: false, code: "NOT_FOUND_OR_EXPIRED", message: "配对会话不存在或已过期" } };
    }
    if (!timingSafeHexEqual(hashClaimToken(claimToken), s.claimTokenHash)) {
      return { status: 403, body: { ok: false, code: "FORBIDDEN", message: "配对认领凭证不匹配" } };
    }
    if (s.status === "pending") {
      return { status: 200, body: { ok: true, status: "pending", expiresAt: s.expiresAt } };
    }
    // Burn-after-reading: deliver encrypted subscription once, then immediately purge from relay.
    const replyCiphertext = s.replyCiphertext;
    sessions.delete(sessionId);
    return {
      status: 200,
      body: { ok: true, status: "completed", replyCiphertext }
    };
  }

  function cancelSession(body) {
    sweep();
    if (!body || typeof body !== "object") {
      return { status: 400, body: { ok: false, code: "INVALID_BODY", message: "请求体无效" } };
    }
    const { sessionId, claimToken } = body;
    if (!SESSION_ID_RE.test(String(sessionId || "")) || typeof claimToken !== "string" || claimToken.length < 16) {
      return { status: 400, body: { ok: false, code: "INVALID_PARAMS", message: "取消参数无效" } };
    }
    const s = sessions.get(sessionId);
    if (!s) {
      return { status: 200, body: { ok: true, status: "already_gone" } };
    }
    if (!timingSafeHexEqual(hashClaimToken(claimToken), s.claimTokenHash)) {
      return { status: 403, body: { ok: false, code: "FORBIDDEN", message: "配对认领凭证不匹配" } };
    }
    sessions.delete(sessionId);
    return { status: 200, body: { ok: true, status: "cancelled" } };
  }

  function stats() {
    sweep();
    return { activeSessions: sessions.size };
  }

  return {
    createSession,
    getOffer,
    completeSession,
    pollSession,
    cancelSession,
    stats,
    sweep
  };
}

module.exports = {
  MIN_TTL_SECONDS,
  MAX_TTL_SECONDS,
  DEFAULT_TTL_SECONDS,
  createRelayCore
};
