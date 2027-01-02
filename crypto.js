"use strict";
// Browser Web Crypto implementation of the F2 E2E-encrypted pairing protocol.
// Byte-for-byte compatible with tools/f2/pairing-crypto.cjs (Node.js node:crypto).

(function initCampusF2Crypto(globalScope) {
  const PAIR_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const PAIR_CODE_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  function toBase64Url(bytes) {
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let binary = "";
    for (let i = 0; i < arr.length; i++) {
      binary += String.fromCharCode(arr[i]);
    }
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  }

  function fromBase64Url(str) {
    if (typeof str !== "string" || !/^[A-Za-z0-9_-]+={0,2}$/.test(str)) {
      throw new Error("Base64URL 格式无效");
    }
    const base64 = str.replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (base64.length % 4)) % 4;
    const binary = atob(base64 + "=".repeat(padLen));
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  }

  function toHex(bytes) {
    return Array.from(new Uint8Array(bytes))
      .map(b => b.toString(16).padStart(2, "0"))
      .join("");
  }

  function normalizePairCode(raw) {
    const clean = String(raw || "").replace(/[\s-]+/g, "").toUpperCase();
    if (!PAIR_CODE_RE.test(clean)) {
      throw new Error("配对码格式无效，需要 8 位字母或数字（不含 0/1/I/O）");
    }
    return clean;
  }

  function formatPairCode(raw) {
    const clean = normalizePairCode(raw);
    return clean.slice(0, 4) + "-" + clean.slice(4);
  }

  async function deriveSessionParams(rawPairCode) {
    if (!globalScope.crypto?.subtle) {
      throw new Error("当前环境缺少 Web Crypto (HTTPS 安全上下文)");
    }
    const pairCode = normalizePairCode(rawPairCode);
    const idDigest = await globalScope.crypto.subtle.digest(
      "SHA-256",
      encoder.encode("campus-f2-pair-id:v1:" + pairCode)
    );
    const sessionId = toHex(idDigest).slice(0, 32);

    const baseKey = await globalScope.crypto.subtle.importKey(
      "raw",
      encoder.encode("campus-f2-pair-ikm:v1:" + pairCode),
      "HKDF",
      false,
      ["deriveKey"]
    );
    const encKey = await globalScope.crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: encoder.encode(sessionId),
        info: encoder.encode("campus-f2-pair-aes256gcm:v1")
      },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );

    return {
      pairCode,
      formattedCode: pairCode.slice(0, 4) + "-" + pairCode.slice(4),
      sessionId,
      encKey
    };
  }

  async function computeConfirmCode(rawPairCode, vapidPublicKey) {
    const pairCode = normalizePairCode(rawPairCode);
    const pub = String(vapidPublicKey || "").trim();
    if (!pub) throw new Error("缺少 VAPID 公钥");
    const digest = new Uint8Array(
      await globalScope.crypto.subtle.digest(
        "SHA-256",
        encoder.encode("campus-f2-confirm:v1:" + pairCode + ":" + pub)
      )
    );
    let code = "";
    for (let i = 0; i < 4; i++) {
      code += PAIR_ALPHABET[digest[i] & 31];
    }
    return code;
  }

  async function encryptJson(encKey, aad, value) {
    const iv = globalScope.crypto.getRandomValues(new Uint8Array(12));
    const plaintext = encoder.encode(JSON.stringify(value));
    const encrypted = await globalScope.crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: encoder.encode(String(aad || "")),
        tagLength: 128
      },
      encKey,
      plaintext
    );
    return {
      v: 1,
      iv: toBase64Url(iv),
      ct: toBase64Url(new Uint8Array(encrypted))
    };
  }

  async function decryptJson(encKey, aad, envelope) {
    if (!envelope || envelope.v !== 1 || typeof envelope.iv !== "string" || typeof envelope.ct !== "string") {
      throw new Error("密文信封格式无效");
    }
    const iv = fromBase64Url(envelope.iv);
    const ct = fromBase64Url(envelope.ct);
    if (iv.length !== 12 || ct.length < 17) {
      throw new Error("密文长度无效");
    }
    let plainBuf;
    try {
      plainBuf = await globalScope.crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv,
          additionalData: encoder.encode(String(aad || "")),
          tagLength: 128
        },
        encKey,
        ct
      );
    } catch {
      throw new Error("配对密文校验失败，请检查 8 位配对码是否输入正确");
    }
    return JSON.parse(decoder.decode(plainBuf));
  }

  globalScope.CampusF2Crypto = {
    PAIR_ALPHABET,
    toBase64Url,
    fromBase64Url,
    normalizePairCode,
    formatPairCode,
    deriveSessionParams,
    computeConfirmCode,
    encryptJson,
    decryptJson
  };
})(typeof self !== "undefined" ? self : window);
