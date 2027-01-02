"use strict";
// End-to-end encrypted pairing cryptography & RFC 8292 VAPID key generation.
// Zero external dependencies (Node.js 24 built-in node:crypto).
// Wire-compatible byte-for-byte with pwa/crypto.js (Browser Web Crypto API).

const crypto = require("node:crypto");

const PAIR_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 unambiguous chars (no 0/1/I/O)
const PAIR_CODE_LEN = 8;
const PAIR_CODE_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/;

function pad32(buf) {
  if (buf.length === 32) return buf;
  if (buf.length > 32) throw new Error("P-256 坐标长度异常");
  return Buffer.concat([Buffer.alloc(32 - buf.length, 0), buf]);
}

function generateVapidKeyPair() {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = privateKey.export({ format: "jwk" });
  const x = pad32(Buffer.from(jwk.x, "base64url"));
  const y = pad32(Buffer.from(jwk.y, "base64url"));
  const d = pad32(Buffer.from(jwk.d, "base64url"));
  const publicKey = Buffer.concat([Buffer.from([0x04]), x, y]).toString("base64url");
  return {
    publicKey,
    privateKey: d.toString("base64url")
  };
}

function generatePairCode() {
  const bytes = crypto.randomBytes(PAIR_CODE_LEN);
  let out = "";
  for (let i = 0; i < PAIR_CODE_LEN; i++) {
    out += PAIR_ALPHABET[bytes[i] & 31];
  }
  return out;
}

function formatPairCode(raw) {
  const clean = normalizePairCode(raw);
  return clean.slice(0, 4) + "-" + clean.slice(4);
}

function normalizePairCode(raw) {
  const clean = String(raw ?? "").replace(/[\s-]+/g, "").toUpperCase();
  if (!PAIR_CODE_RE.test(clean)) {
    throw new Error("配对码格式无效，需要 8 位字母或数字（不含 0/1/I/O）");
  }
  return clean;
}

function sha256Hex(input) {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function generateClaimToken() {
  return crypto.randomBytes(32).toString("base64url");
}

function deriveSessionParams(rawPairCode) {
  const pairCode = normalizePairCode(rawPairCode);
  const sessionId = sha256Hex("campus-f2-pair-id:v1:" + pairCode).slice(0, 32);
  const ikm = Buffer.from("campus-f2-pair-ikm:v1:" + pairCode, "utf8");
  const salt = Buffer.from(sessionId, "utf8");
  const info = Buffer.from("campus-f2-pair-aes256gcm:v1", "utf8");
  const encKey = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, info, 32));
  return {
    pairCode,
    formattedCode: pairCode.slice(0, 4) + "-" + pairCode.slice(4),
    sessionId,
    encKey
  };
}

function computeConfirmCode(rawPairCode, vapidPublicKey) {
  const pairCode = normalizePairCode(rawPairCode);
  const pub = String(vapidPublicKey || "").trim();
  if (!pub) throw new Error("缺少 VAPID 公钥");
  const digest = crypto.createHash("sha256")
    .update("campus-f2-confirm:v1:" + pairCode + ":" + pub, "utf8")
    .digest();
  let code = "";
  for (let i = 0; i < 4; i++) {
    code += PAIR_ALPHABET[digest[i] & 31];
  }
  return code;
}

function encryptJson(encKey, aad, value) {
  if (!Buffer.isBuffer(encKey) || encKey.length !== 32) {
    throw new Error("加密密钥长度必须为 32 字节");
  }
  const iv = crypto.randomBytes(12);
  const plaintext = Buffer.from(JSON.stringify(value), "utf8");
  const cipher = crypto.createCipheriv("aes-256-gcm", encKey, iv);
  cipher.setAAD(Buffer.from(String(aad || ""), "utf8"));
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return {
    v: 1,
    iv: iv.toString("base64url"),
    ct: encrypted.toString("base64url")
  };
}

function decryptJson(encKey, aad, envelope) {
  if (!Buffer.isBuffer(encKey) || encKey.length !== 32) {
    throw new Error("解密密钥长度必须为 32 字节");
  }
  if (!envelope || envelope.v !== 1 || typeof envelope.iv !== "string" || typeof envelope.ct !== "string") {
    throw new Error("密文信封格式无效");
  }
  const iv = Buffer.from(envelope.iv, "base64url");
  const combined = Buffer.from(envelope.ct, "base64url");
  if (iv.length !== 12 || combined.length < 17) {
    throw new Error("密文长度无效");
  }
  const body = combined.subarray(0, combined.length - 16);
  const tag = combined.subarray(combined.length - 16);
  const decipher = crypto.createDecipheriv("aes-256-gcm", encKey, iv);
  decipher.setAAD(Buffer.from(String(aad || ""), "utf8"));
  decipher.setAuthTag(tag);
  let plaintext;
  try {
    plaintext = Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("密文校验失败（配对码不匹配或数据已被篡改）");
  }
  return JSON.parse(plaintext);
}

module.exports = {
  PAIR_ALPHABET,
  PAIR_CODE_LEN,
  generateVapidKeyPair,
  generatePairCode,
  formatPairCode,
  normalizePairCode,
  sha256Hex,
  generateClaimToken,
  deriveSessionParams,
  computeConfirmCode,
  encryptJson,
  decryptJson
};
