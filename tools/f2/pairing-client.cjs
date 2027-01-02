"use strict";
// PC-side E2E-encrypted pairing session client.
// Communicates ONLY via outbound HTTPS/HTTP requests to the pairing relay; never opens inbound ports.

const {
  generatePairCode,
  generateClaimToken,
  sha256Hex,
  deriveSessionParams,
  computeConfirmCode,
  encryptJson,
  decryptJson
} = require("./pairing-crypto.cjs");
const { validateRelayUrl, validatePushSubscription, sanitizeLabel } = require("./validation.cjs");

async function postJson(url, body, fetchImpl = fetch) {
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000)
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = { ok: false, message: `中继返回非 JSON 响应 (HTTP ${res.status})` };
  }
  return { status: res.status, data };
}

async function startPairingSession({
  store,
  relayUrl,
  pwaUrl = "",
  ttlSeconds = 600,
  allowLocalHttp = false,
  fetchImpl = fetch,
  nowFn = () => Date.now()
}) {
  const checkedRelay = validateRelayUrl(relayUrl, { allowLocalHttp });
  if (!checkedRelay.ok) {
    throw new Error(checkedRelay.reason);
  }
  const vapid = store.ensureVapid();
  const rawCode = generatePairCode();
  const params = deriveSessionParams(rawCode);
  const claimToken = generateClaimToken();
  const claimTokenHash = sha256Hex(claimToken);
  const confirmCode = computeConfirmCode(rawCode, vapid.publicKey);
  const now = nowFn();
  const expiresAt = now + ttlSeconds * 1000;

  const offerPayload = {
    v: 1,
    vapidPublicKey: vapid.publicKey,
    confirmCode,
    createdAt: now,
    expiresAt
  };
  const offerCiphertext = encryptJson(
    params.encKey,
    "campus-f2-pair-offer:v1:" + params.sessionId,
    offerPayload
  );

  const created = await postJson(
    checkedRelay.url + "/api/pair/create",
    {
      sessionId: params.sessionId,
      claimTokenHash,
      offerCiphertext,
      ttlSeconds
    },
    fetchImpl
  );

  if (created.status !== 201 || !created.data?.ok) {
    throw new Error("创建配对会话失败：" + (created.data?.message || `HTTP ${created.status}`));
  }

  let pairLink = "";
  if (pwaUrl) {
    const u = new URL(pwaUrl);
    u.searchParams.set("code", params.formattedCode);
    if (u.origin !== checkedRelay.origin) {
      u.searchParams.set("relay", checkedRelay.url);
    }
    pairLink = u.toString();
  }

  return {
    pairCode: params.pairCode,
    formattedCode: params.formattedCode,
    sessionId: params.sessionId,
    encKey: params.encKey,
    claimToken,
    confirmCode,
    relayUrl: checkedRelay.url,
    pwaUrl,
    pairLink,
    createdAt: now,
    expiresAt: created.data.expiresAt || expiresAt
  };
}

async function pollPairingOnce({
  session,
  store,
  validationOptions = {},
  fetchImpl = fetch,
  nowFn = () => Date.now()
}) {
  if (nowFn() >= session.expiresAt) {
    return { status: "expired", message: "配对码已过期，请重新发起配对" };
  }
  const polled = await postJson(
    session.relayUrl + "/api/pair/poll",
    {
      sessionId: session.sessionId,
      claimToken: session.claimToken
    },
    fetchImpl
  );

  if (polled.status === 404) {
    return { status: "expired", message: polled.data?.message || "配对会话已过期或已被取消" };
  }
  if (polled.status !== 200 || !polled.data?.ok) {
    throw new Error("轮询配对状态失败：" + (polled.data?.message || `HTTP ${polled.status}`));
  }
  if (polled.data.status === "pending") {
    return { status: "pending", expiresAt: polled.data.expiresAt || session.expiresAt };
  }

  const reply = decryptJson(
    session.encKey,
    "campus-f2-pair-reply:v1:" + session.sessionId,
    polled.data.replyCiphertext
  );

  if (!reply || reply.confirmCode !== session.confirmCode) {
    throw new Error("手机回传的配对核对码不匹配，已拒绝保存");
  }
  const checkedSub = validatePushSubscription(reply.subscription, validationOptions);
  if (!checkedSub.ok) {
    throw new Error("手机回传的推送订阅未通过安全校验：" + checkedSub.reason);
  }
  const saved = store.registerPairedDevice(
    {
      sessionId: session.sessionId,
      deviceId: reply.deviceId,
      label: sanitizeLabel(reply.deviceLabel || "iPhone PWA"),
      confirmCode: session.confirmCode,
      subscription: checkedSub.subscription
    },
    validationOptions
  );
  return { status: "completed", device: saved };
}

async function cancelPairingSession(session, fetchImpl = fetch) {
  try {
    await postJson(
      session.relayUrl + "/api/pair/cancel",
      {
        sessionId: session.sessionId,
        claimToken: session.claimToken
      },
      fetchImpl
    );
  } catch {
    // Best-effort cleanup on exit/cancel.
  }
}

module.exports = {
  startPairingSession,
  pollPairingOnce,
  cancelPairingSession
};
