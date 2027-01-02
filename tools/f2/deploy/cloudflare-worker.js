"use strict";
// Minimal zero-knowledge F2 Pairing Relay for Cloudflare Workers / Edge Functions (optional deployment).
// Uses in-memory isolate Map OR optional Cloudflare KV binding (env.F2_PAIR_KV) for cross-edge durability.
// Never sees plaintext VAPID keys, subscription endpoints, p256dh, or auth secrets.

const SESSION_ID_RE = /^[a-f0-9]{32}$/;
const CLAIM_HASH_RE = /^[a-f0-9]{64}$/;
const ENVELOPE_B64_RE = /^[A-Za-z0-9_-]+$/;
const MIN_TTL = 30;
const MAX_TTL = 900;
const DEFAULT_TTL = 600;
const MAX_ENVELOPE_LEN = 8192;

const memorySessions = new Map();

function isValidEnvelope(env) {
  return Boolean(
    env &&
    typeof env === "object" &&
    env.v === 1 &&
    typeof env.iv === "string" &&
    typeof env.ct === "string" &&
    env.iv.length >= 12 &&
    env.iv.length <= 64 &&
    env.ct.length >= 24 &&
    env.ct.length <= MAX_ENVELOPE_LEN &&
    ENVELOPE_B64_RE.test(env.iv) &&
    ENVELOPE_B64_RE.test(env.ct)
  );
}

async function sha256Hex(str) {
  const bytes = new TextEncoder().encode(String(str || ""));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  const allowed = env?.ALLOWED_ORIGIN || "*";
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  };
  if (origin && (allowed === "*" || allowed.split(",").map(s => s.trim()).includes(origin))) {
    headers["Access-Control-Allow-Origin"] = allowed === "*" ? "*" : origin;
    headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type";
    headers["Access-Control-Max-Age"] = "600";
  }
  return headers;
}

function jsonResponse(status, body, headers) {
  return new Response(JSON.stringify(body), { status, headers });
}

async function loadSession(env, sessionId) {
  const now = Date.now();
  if (env?.F2_PAIR_KV) {
    const raw = await env.F2_PAIR_KV.get("f2pair:" + sessionId);
    if (!raw) return null;
    const rec = JSON.parse(raw);
    if (rec.expiresAt <= now) {
      await env.F2_PAIR_KV.delete("f2pair:" + sessionId);
      return null;
    }
    return rec;
  }
  const rec = memorySessions.get(sessionId);
  if (!rec) return null;
  if (rec.expiresAt <= now) {
    memorySessions.delete(sessionId);
    return null;
  }
  return rec;
}

async function saveSession(env, sessionId, rec) {
  const ttlSec = Math.max(60, Math.ceil((rec.expiresAt - Date.now()) / 1000));
  if (env?.F2_PAIR_KV) {
    await env.F2_PAIR_KV.put("f2pair:" + sessionId, JSON.stringify(rec), { expirationTtl: ttlSec });
    return;
  }
  memorySessions.set(sessionId, rec);
}

async function deleteSession(env, sessionId) {
  if (env?.F2_PAIR_KV) {
    await env.F2_PAIR_KV.delete("f2pair:" + sessionId);
    return;
  }
  memorySessions.delete(sessionId);
}

export default {
  async fetch(request, env) {
    const headers = corsHeaders(request, env);
    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS" && pathname.startsWith("/api/pair/")) {
      return new Response(null, { status: 204, headers });
    }
    if (request.method === "GET" && pathname === "/healthz") {
      return jsonResponse(200, { ok: true, service: "campus-timeline-f2-pair-relay" }, headers);
    }
    if (request.method === "GET" && pathname === "/api/pair/offer") {
      const sessionId = url.searchParams.get("sessionId") || "";
      if (!SESSION_ID_RE.test(sessionId)) {
        return jsonResponse(400, { ok: false, code: "INVALID_SESSION_ID", message: "配对会话编号无效" }, headers);
      }
      const s = await loadSession(env, sessionId);
      if (!s) {
        return jsonResponse(404, { ok: false, code: "NOT_FOUND_OR_EXPIRED", message: "配对码不存在或已过期" }, headers);
      }
      if (s.status !== "pending") {
        return jsonResponse(409, { ok: false, code: "ALREADY_USED", message: "该配对码已被使用，请重新生成" }, headers);
      }
      return jsonResponse(200, { ok: true, sessionId: s.sessionId, offerCiphertext: s.offerCiphertext, expiresAt: s.expiresAt }, headers);
    }

    if (request.method !== "POST") {
      return jsonResponse(404, { ok: false, code: "NOT_FOUND", message: "仅提供 F2 配对接口" }, headers);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse(400, { ok: false, code: "BAD_REQUEST", message: "JSON 格式无效" }, headers);
    }

    if (pathname === "/api/pair/create") {
      const { sessionId, claimTokenHash, offerCiphertext, ttlSeconds } = body || {};
      if (!SESSION_ID_RE.test(String(sessionId || "")) || !CLAIM_HASH_RE.test(String(claimTokenHash || "")) || !isValidEnvelope(offerCiphertext)) {
        return jsonResponse(400, { ok: false, code: "INVALID_PARAMS", message: "配对创建参数无效" }, headers);
      }
      if (await loadSession(env, sessionId)) {
        return jsonResponse(409, { ok: false, code: "SESSION_EXISTS", message: "配对会话已存在" }, headers);
      }
      const ttl = Math.max(MIN_TTL, Math.min(MAX_TTL, Number.isFinite(ttlSeconds) ? Math.floor(ttlSeconds) : DEFAULT_TTL));
      const now = Date.now();
      const expiresAt = now + ttl * 1000;
      await saveSession(env, sessionId, {
        sessionId,
        claimTokenHash,
        offerCiphertext,
        replyCiphertext: null,
        status: "pending",
        createdAt: now,
        expiresAt
      });
      return jsonResponse(201, { ok: true, sessionId, expiresAt, ttlSeconds: ttl }, headers);
    }

    if (pathname === "/api/pair/complete") {
      const { sessionId, replyCiphertext } = body || {};
      if (!SESSION_ID_RE.test(String(sessionId || "")) || !isValidEnvelope(replyCiphertext)) {
        return jsonResponse(400, { ok: false, code: "INVALID_PARAMS", message: "配对回传参数无效" }, headers);
      }
      const s = await loadSession(env, sessionId);
      if (!s) {
        return jsonResponse(404, { ok: false, code: "NOT_FOUND_OR_EXPIRED", message: "配对会话不存在或已过期" }, headers);
      }
      if (s.status !== "pending") {
        return jsonResponse(409, { ok: false, code: "ALREADY_COMPLETED", message: "该配对码已被使用，拒绝重复提交" }, headers);
      }
      s.replyCiphertext = replyCiphertext;
      s.status = "completed";
      await saveSession(env, sessionId, s);
      return jsonResponse(200, { ok: true, status: "completed" }, headers);
    }

    if (pathname === "/api/pair/poll") {
      const { sessionId, claimToken } = body || {};
      if (!SESSION_ID_RE.test(String(sessionId || "")) || typeof claimToken !== "string" || claimToken.length < 16) {
        return jsonResponse(400, { ok: false, code: "INVALID_PARAMS", message: "轮询参数无效" }, headers);
      }
      const s = await loadSession(env, sessionId);
      if (!s) {
        return jsonResponse(404, { ok: false, code: "NOT_FOUND_OR_EXPIRED", message: "配对会话不存在或已过期" }, headers);
      }
      const hash = await sha256Hex(claimToken);
      if (!timingSafeEqualStr(hash, s.claimTokenHash)) {
        return jsonResponse(403, { ok: false, code: "FORBIDDEN", message: "配对认领凭证不匹配" }, headers);
      }
      if (s.status === "pending") {
        return jsonResponse(200, { ok: true, status: "pending", expiresAt: s.expiresAt }, headers);
      }
      await deleteSession(env, sessionId);
      return jsonResponse(200, { ok: true, status: "completed", replyCiphertext: s.replyCiphertext }, headers);
    }

    if (pathname === "/api/pair/cancel") {
      const { sessionId, claimToken } = body || {};
      if (!SESSION_ID_RE.test(String(sessionId || "")) || typeof claimToken !== "string" || claimToken.length < 16) {
        return jsonResponse(400, { ok: false, code: "INVALID_PARAMS", message: "取消参数无效" }, headers);
      }
      const s = await loadSession(env, sessionId);
      if (!s) {
        return jsonResponse(200, { ok: true, status: "already_gone" }, headers);
      }
      const hash = await sha256Hex(claimToken);
      if (!timingSafeEqualStr(hash, s.claimTokenHash)) {
        return jsonResponse(403, { ok: false, code: "FORBIDDEN", message: "配对认领凭证不匹配" }, headers);
      }
      await deleteSession(env, sessionId);
      return jsonResponse(200, { ok: true, status: "cancelled" }, headers);
    }

    return jsonResponse(404, { ok: false, code: "NOT_FOUND", message: "仅提供 F2 配对接口" }, headers);
  }
};
