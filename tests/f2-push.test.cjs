"use strict";
// Isolated automated test suite for F2 (Web Push pairing, validation, relay, sender, icons, and SW routing).
// Runs with zero external npm dependencies in CI; additionally verifies real web-push@4.0.0 when tools/f2/node_modules exists.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const vm = require("node:vm");

const f2Crypto = require("../tools/f2/pairing-crypto.cjs");
const validation = require("../tools/f2/validation.cjs");
const { createF2Store } = require("../tools/f2/state-store.cjs");
const { createRelayCore } = require("../tools/f2/relay-core.cjs");
const { startRelayServer } = require("../tools/f2/relay-server.cjs");
const { startPairingSession, pollPairingOnce, cancelPairingSession } = require("../tools/f2/pairing-client.cjs");
const { buildSyntheticEvent, sendToDevice, sendSyntheticEvent, createWebPushTransport } = require("../tools/f2/push-sender.cjs");
const { generateIconPng } = require("../tools/f2/icon-gen.cjs");
const { buildPwaBundle } = require("../tools/f2/build-pwa.cjs");

function makeTempDir(prefix = "campus-f2-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeP256Sub(endpoint) {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = privateKey.export({ format: "jwk" });
  const p256dh = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x, "base64url"),
    Buffer.from(jwk.y, "base64url")
  ]).toString("base64url");
  const auth = crypto.randomBytes(16).toString("base64url");
  return {
    endpoint,
    expirationTime: null,
    keys: { p256dh, auth }
  };
}

function loadBrowserCryptoSandbox() {
  const code = fs.readFileSync(path.resolve(__dirname, "..", "pwa", "crypto.js"), "utf8");
  const sandbox = {
    crypto: globalThis.crypto,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    btoa: str => Buffer.from(str, "binary").toString("base64"),
    atob: str => Buffer.from(str, "base64").toString("binary")
  };
  sandbox.self = sandbox;
  sandbox.window = sandbox;
  vm.runInNewContext(code, sandbox, { filename: "pwa/crypto.js" });
  return sandbox.CampusF2Crypto;
}

test("F2 加密协议：Node 与浏览器 Web Crypto 端到端双向互通并抵御篡改", async () => {
  const browserCrypto = loadBrowserCryptoSandbox();
  const rawCode = f2Crypto.generatePairCode();
  const vapid = f2Crypto.generateVapidKeyPair();

  const nodeParams = f2Crypto.deriveSessionParams(rawCode);
  const webParams = await browserCrypto.deriveSessionParams(nodeParams.formattedCode);
  assert.equal(webParams.sessionId, nodeParams.sessionId);
  assert.equal(webParams.formattedCode, nodeParams.formattedCode);

  const nodeConfirm = f2Crypto.computeConfirmCode(rawCode, vapid.publicKey);
  const webConfirm = await browserCrypto.computeConfirmCode(rawCode, vapid.publicKey);
  assert.equal(webConfirm, nodeConfirm);
  assert.equal(webConfirm.length, 4);

  // PC -> Phone offer encryption & browser decryption
  const aadOffer = "campus-f2-pair-offer:v1:" + nodeParams.sessionId;
  const offer = { vapidPublicKey: vapid.publicKey, confirmCode: nodeConfirm, expiresAt: Date.now() + 60000 };
  const offerCt = f2Crypto.encryptJson(nodeParams.encKey, aadOffer, offer);
  const decryptedOffer = await browserCrypto.decryptJson(webParams.encKey, aadOffer, offerCt);
  assert.deepEqual(JSON.parse(JSON.stringify(decryptedOffer)), offer);

  // Phone -> PC reply encryption & Node decryption
  const aadReply = "campus-f2-pair-reply:v1:" + nodeParams.sessionId;
  const reply = { deviceId: "dev-test123456", confirmCode: webConfirm, subscription: makeFakeP256Sub("https://web.push.apple.com/Qtest-sub") };
  const replyCt = await browserCrypto.encryptJson(webParams.encKey, aadReply, reply);
  const decryptedReply = f2Crypto.decryptJson(nodeParams.encKey, aadReply, replyCt);
  assert.deepEqual(decryptedReply, reply);

  // Wrong pairCode or wrong AAD must fail GCM tag verification
  const wrongParams = f2Crypto.deriveSessionParams(f2Crypto.generatePairCode());
  assert.throws(() => f2Crypto.decryptJson(wrongParams.encKey, aadReply, replyCt), /校验失败/);
  assert.throws(() => f2Crypto.decryptJson(nodeParams.encKey, "wrong-aad", replyCt), /校验失败/);
});

test("F2 安全白名单：只允许受信任浏览器推送端点，拦截任意地址与内网 SSRF", () => {
  const allowed = [
    "https://web.push.apple.com/QAB123456789",
    "https://sgp.push.apple.com/QAB123456789",
    "https://fcm.googleapis.com/fcm/send/eXampleToken",
    "https://updates.push.services.mozilla.com/wpush/v2/gAAAAAB",
    "https://wns2-sg2p.notify.windows.com/w/?token=abc"
  ];
  for (const ep of allowed) {
    const res = validation.validatePushSubscription(makeFakeP256Sub(ep));
    assert.equal(res.ok, true, ep);
  }

  const blocked = [
    "http://web.push.apple.com/insecure",
    "https://web.push.apple.com:8443/custom-port",
    "https://user:pass@web.push.apple.com/with-creds",
    "https://127.0.0.1/push",
    "https://localhost/push",
    "https://192.168.1.10/push",
    "https://10.0.0.5/push",
    "https://evil.example.com/exfiltrate",
    "https://web.push.apple.com.evil.com/fake",
    "https://web.push.apple.com/"
  ];
  for (const ep of blocked) {
    const res = validation.validatePushSubscription(makeFakeP256Sub(ep));
    assert.equal(res.ok, false, "should block " + ep);
  }

  // Bad key sizes must be rejected
  const badKeySub = makeFakeP256Sub("https://web.push.apple.com/Qtest");
  badKeySub.keys.auth = Buffer.from("short").toString("base64url");
  assert.equal(validation.validatePushSubscription(badKeySub).ok, false);
});

test("F2 配对中继与客户端：完整加密配对、阅后即焚、防重放、防过期、防伪造认领", async () => {
  let fakeNow = 1_800_000_000_000;
  const nowFn = () => fakeNow;
  const relay = await startRelayServer({ nowFn });
  const tmpDir = makeTempDir();
  const store = createF2Store({ stateDir: tmpDir, nowFn });
  const browserCrypto = loadBrowserCryptoSandbox();

  try {
    // 1. PC starts pairing session
    const session = await startPairingSession({
      store,
      relayUrl: relay.baseUrl,
      pwaUrl: "https://example.github.io/pwa/",
      ttlSeconds: 120,
      allowLocalHttp: true,
      nowFn
    });
    assert.equal(relay.core.stats().activeSessions, 1);

    // 2. Wrong claimToken cannot poll or cancel
    const badPoll = await fetch(relay.baseUrl + "/api/pair/poll", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: session.sessionId, claimToken: "wrong-token-1234567890" })
    });
    assert.equal(badPoll.status, 403);

    // 3. Pending before phone completes
    const pendingRes = await pollPairingOnce({ session, store, nowFn });
    assert.equal(pendingRes.status, "pending");

    // 4. Phone fetches encrypted offer, decrypts, verifies confirmCode, submits encrypted Apple subscription
    const webParams = await browserCrypto.deriveSessionParams(session.formattedCode);
    const offerHttp = await fetch(`${relay.baseUrl}/api/pair/offer?sessionId=${webParams.sessionId}`);
    assert.equal(offerHttp.status, 200);
    const offerBody = await offerHttp.json();
    // Relay never sees raw VAPID key in plaintext
    assert.ok(!JSON.stringify(offerBody).includes(store.ensureVapid().publicKey));

    const offer = await browserCrypto.decryptJson(
      webParams.encKey,
      "campus-f2-pair-offer:v1:" + webParams.sessionId,
      offerBody.offerCiphertext
    );
    const phoneConfirm = await browserCrypto.computeConfirmCode(session.pairCode, offer.vapidPublicKey);
    assert.equal(phoneConfirm, session.confirmCode);

    const fakeAppleSub = makeFakeP256Sub("https://web.push.apple.com/Qfake-iphone-14-pro-token");
    const replyCiphertext = await browserCrypto.encryptJson(
      webParams.encKey,
      "campus-f2-pair-reply:v1:" + webParams.sessionId,
      {
        v: 1,
        deviceId: "dev-iphone14pro01",
        deviceLabel: "iPhone · Safari PWA",
        confirmCode: phoneConfirm,
        pairedAt: fakeNow,
        subscription: fakeAppleSub
      }
    );

    const complete1 = await fetch(relay.baseUrl + "/api/pair/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: webParams.sessionId, replyCiphertext })
    });
    assert.equal(complete1.status, 200);

    // 5. Replay complete must be rejected with 409
    const complete2 = await fetch(relay.baseUrl + "/api/pair/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: webParams.sessionId, replyCiphertext })
    });
    assert.equal(complete2.status, 409);

    // 6. PC polls once -> receives decrypted device, relay burns session immediately
    const doneRes = await pollPairingOnce({ session, store, nowFn });
    assert.equal(doneRes.status, "completed");
    assert.equal(doneRes.device.deviceId, "dev-iphone14pro01");
    assert.equal(relay.core.stats().activeSessions, 0);

    // 7. Second poll sees 404 expired/burned
    const secondPoll = await pollPairingOnce({ session, store, nowFn });
    assert.equal(secondPoll.status, "expired");

    // 8. PC store rejects session replay
    assert.throws(() => store.registerPairedDevice({
      sessionId: session.sessionId,
      deviceId: "dev-replay-0001",
      label: "Replay",
      subscription: fakeAppleSub
    }), /重放/);

    // 9. Expiration test
    const expiringSession = await startPairingSession({
      store,
      relayUrl: relay.baseUrl,
      ttlSeconds: 60,
      allowLocalHttp: true,
      nowFn
    });
    fakeNow += 61 * 1000;
    const expiredOffer = await fetch(`${relay.baseUrl}/api/pair/offer?sessionId=${expiringSession.sessionId}`);
    assert.equal(expiredOffer.status, 404);
    const expiredPoll = await pollPairingOnce({ session: expiringSession, store, nowFn });
    assert.equal(expiredPoll.status, "expired");

    // 10. Cancel test
    const cancelSession = await startPairingSession({
      store,
      relayUrl: relay.baseUrl,
      ttlSeconds: 120,
      allowLocalHttp: true,
      nowFn
    });
    await cancelPairingSession(cancelSession);
    const afterCancel = await fetch(`${relay.baseUrl}/api/pair/offer?sessionId=${cancelSession.sessionId}`);
    assert.equal(afterCancel.status, 404);
  } finally {
    await relay.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("F2 推送发送器：区分服务受理、去重、临时失败重试、订阅失效、撤销后停止投递与脱敏", async () => {
  const tmpDir = makeTempDir();
  const store = createF2Store({ stateDir: tmpDir });
  const sub = makeFakeP256Sub("https://web.push.apple.com/Qsecret-path-never-log-me");

  try {
    store.registerPairedDevice({
      sessionId: "a".repeat(32),
      deviceId: "dev-iphone-test01",
      label: "iPhone 14 Pro",
      confirmCode: "K7M4",
      subscription: sub
    });

    // Redaction must hide real endpoint path and all keys
    const summary = validation.redactDeviceSummary(store.getDevice("dev-iphone-test01"));
    const serializedSummary = JSON.stringify(summary);
    assert.ok(!serializedSummary.includes("Qsecret-path-never-log-me"));
    assert.ok(!serializedSummary.includes(sub.keys.p256dh));
    assert.ok(!serializedSummary.includes(sub.keys.auth));
    assert.equal(summary.endpointHost, "https://web.push.apple.com/[REDACTED]");

    let outboundCalls = 0;
    let nextBehavior = async () => ({ statusCode: 201, headers: {} });
    const mockTransport = {
      async send(req) {
        outboundCalls++;
        return nextBehavior(req);
      }
    };

    // 1. Accepted by push service (distinct from human visibility!)
    const ev1 = buildSyntheticEvent({ eventId: "f2-evt-001" });
    const r1 = await sendToDevice({ store, deviceId: "dev-iphone-test01", event: ev1, transport: mockTransport });
    assert.equal(r1.ok, true);
    assert.equal(r1.outcome, "accepted");
    assert.equal(r1.pushServiceAccepted, true);
    assert.equal(r1.deviceVisible, "unverified_until_user_confirms");
    assert.equal(outboundCalls, 1);

    // 2. Duplicate trigger with same eventId must be skipped without hitting Push Service again
    const r1Dup = await sendToDevice({ store, deviceId: "dev-iphone-test01", event: ev1, transport: mockTransport });
    assert.equal(r1Dup.ok, true);
    assert.equal(r1Dup.outcome, "skipped_duplicate");
    assert.equal(r1Dup.duplicateSkipped, true);
    assert.equal(outboundCalls, 1);

    // 3. Transient failure (429 with Retry-After) keeps device active and allows retry
    const ev2 = buildSyntheticEvent({ eventId: "f2-evt-002" });
    nextBehavior = async () => {
      throw Object.assign(new Error("Too Many Requests"), { statusCode: 429, headers: { "retry-after": "30" } });
    };
    const r2Fail = await sendToDevice({ store, deviceId: "dev-iphone-test01", event: ev2, transport: mockTransport });
    assert.equal(r2Fail.ok, false);
    assert.equal(r2Fail.outcome, "transient_failed");
    assert.equal(r2Fail.retryable, true);
    assert.equal(r2Fail.retryAfterSeconds, 30);
    assert.equal(store.getDevice("dev-iphone-test01").status, "active");

    nextBehavior = async () => ({ statusCode: 201, headers: {} });
    const r2Retry = await sendToDevice({ store, deviceId: "dev-iphone-test01", event: ev2, transport: mockTransport });
    assert.equal(r2Retry.ok, true);
    assert.equal(r2Retry.outcome, "accepted");
    assert.equal(store.getDelivery("f2-evt-002", "dev-iphone-test01").attempts, 2);

    // 3b. Apple APNs 403 BadJwtToken (subject/config issue) must NOT wipe device subscription and must surface sanitized reason
    const vapid = store.ensureVapid();
    assert.ok(vapid.subject.startsWith("https://") && !vapid.subject.endsWith(".invalid"));
    const ev2b = buildSyntheticEvent({ eventId: "f2-evt-002b" });
    nextBehavior = async () => {
      throw Object.assign(new Error("Forbidden"), { statusCode: 403, body: '{"reason":"BadJwtToken"}' });
    };
    const r2bAuth = await sendToDevice({ store, deviceId: "dev-iphone-test01", event: ev2b, transport: mockTransport });
    assert.equal(r2bAuth.ok, false);
    assert.equal(r2bAuth.outcome, "vapid_auth_error");
    assert.equal(r2bAuth.retryable, false);
    assert.match(r2bAuth.reason, /BadJwtToken/);
    assert.equal(store.getDevice("dev-iphone-test01").status, "active");
    assert.ok(store.getDevice("dev-iphone-test01").subscription);

    // 4. Subscription invalid (410 Gone) marks device invalid & scrubs subscription keys
    const ev3 = buildSyntheticEvent({ eventId: "f2-evt-003" });
    nextBehavior = async () => {
      throw Object.assign(new Error("Gone"), { statusCode: 410 });
    };
    const r3Gone = await sendToDevice({ store, deviceId: "dev-iphone-test01", event: ev3, transport: mockTransport });
    assert.equal(r3Gone.ok, false);
    assert.equal(r3Gone.outcome, "subscription_invalid");
    assert.equal(r3Gone.retryable, false);
    assert.equal(store.getDevice("dev-iphone-test01").status, "invalid_subscription");
    assert.equal(store.getDevice("dev-iphone-test01").subscription, null);

    // Subsequent send must NOT make outbound call
    const callsBefore = outboundCalls;
    const ev4 = buildSyntheticEvent({ eventId: "f2-evt-004" });
    const r4Blocked = await sendToDevice({ store, deviceId: "dev-iphone-test01", event: ev4, transport: mockTransport });
    assert.equal(r4Blocked.ok, false);
    assert.equal(r4Blocked.outcome, "subscription_invalid");
    assert.equal(outboundCalls, callsBefore);

    // 5. Re-pair second device and test revocation stops all delivery immediately
    store.registerPairedDevice({
      sessionId: "b".repeat(32),
      deviceId: "dev-iphone-test02",
      label: "iPhone 14 Pro #2",
      confirmCode: "R8N2",
      subscription: makeFakeP256Sub("https://web.push.apple.com/Qdevice-two")
    });
    const revoked = store.revokeDevice("dev-iphone-test02");
    assert.equal(revoked.status, "revoked");
    assert.equal(revoked.subscription, null);

    const callsBeforeRevoke = outboundCalls;
    const ev5 = buildSyntheticEvent({ eventId: "f2-evt-005" });
    const r5 = await sendToDevice({ store, deviceId: "dev-iphone-test02", event: ev5, transport: mockTransport });
    assert.equal(r5.ok, false);
    assert.equal(r5.outcome, "skipped_revoked");
    assert.equal(outboundCalls, callsBeforeRevoke);

    // Broadcast sendSyntheticEvent skips revoked/invalid devices cleanly
    const batch = await sendSyntheticEvent({ store, transport: mockTransport });
    assert.equal(batch.ok, false);
    assert.equal(batch.results.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("F2 真实 web-push@4.0.0 加密与 VAPID 签名集成测试（本地模拟推送服务端）", async t => {
  const webPushEntry = path.resolve(__dirname, "..", "tools", "f2", "node_modules", "web-push", "src", "index.js");
  if (!fs.existsSync(webPushEntry)) {
    t.skip("tools/f2/node_modules 未安装（CI 无外部依赖阶段自动跳过）");
    return;
  }

  const wp = await import(require("node:url").pathToFileURL(webPushEntry).href);
  let receivedReq = null;
  const mockPushServer = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      receivedReq = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks)
      };
      res.writeHead(201, { "Content-Length": "0" });
      res.end();
    });
  });

  await new Promise(resolve => mockPushServer.listen(0, "127.0.0.1", resolve));
  const addr = mockPushServer.address();
  const origin = `http://127.0.0.1:${addr.port}`;
  const tmpDir = makeTempDir();
  const store = createF2Store({ stateDir: tmpDir });

  try {
    const sub = makeFakeP256Sub(`${origin}/mock-apns/device-1`);
    store.registerPairedDevice(
      {
        sessionId: "c".repeat(32),
        deviceId: "dev-real-webpush01",
        label: "Mock APNs Device",
        confirmCode: "W4P9",
        subscription: sub
      },
      { allowedTestOrigins: [origin] }
    );

    // Use real web-push@4.0.0 generateRequestDetails (RFC 8291 aes128gcm + RFC 8292 VAPID ES256)
    // and dispatch its exact generated request to the local mock HTTP push server.
    const realCryptoMockHttpTransport = {
      async send({ subscription, payloadJson, vapid, ttlSeconds, urgency, topic }) {
        const reqDetails = wp.generateRequestDetails(subscription, payloadJson, {
          vapidDetails: {
            subject: vapid.subject,
            publicKey: vapid.publicKey,
            privateKey: vapid.privateKey
          },
          TTL: ttlSeconds,
          urgency,
          topic,
          contentEncoding: "aes128gcm"
        });
        const resp = await fetch(reqDetails.endpoint, {
          method: reqDetails.method,
          headers: reqDetails.headers,
          body: reqDetails.body
        });
        return { statusCode: resp.status, headers: Object.fromEntries(resp.headers.entries()) };
      }
    };

    const ev = buildSyntheticEvent({ eventId: "f2-real-crypto-001" });
    const res = await sendToDevice({
      store,
      deviceId: "dev-real-webpush01",
      event: ev,
      transport: realCryptoMockHttpTransport,
      validationOptions: { allowedTestOrigins: [origin] }
    });

    assert.equal(res.ok, true);
    assert.equal(res.httpStatus, 201);
    assert.ok(receivedReq, "mock push server should have received POST");
    assert.equal(receivedReq.method, "POST");
    assert.equal(receivedReq.headers["content-encoding"], "aes128gcm");
    const authHeader = String(receivedReq.headers["authorization"] || "");
    assert.match(authHeader, /^vapid t=[^,]+,\s*k=/i);
    assert.equal(receivedReq.headers["urgency"], "high");
    assert.equal(receivedReq.headers["topic"], "f2-real-crypto-001");
    assert.ok(receivedReq.body.length > 80, "encrypted aes128gcm body should be non-empty");
    // Plaintext title must NOT appear unencrypted on the wire!
    assert.equal(receivedReq.body.includes(Buffer.from("高等数学")), false);

    // Cryptographically verify the ES256 VAPID JWT signature against our stored public key!
    const jwtMatch = authHeader.match(/t=([^,\s]+),\s*k=([^,\s]+)/);
    assert.ok(jwtMatch);
    const [, jwt, keyParam] = jwtMatch;
    const vapid = store.ensureVapid();
    assert.equal(keyParam, vapid.publicKey);
    const [hB64, pB64, sigB64] = jwt.split(".");
    const pubRaw = Buffer.from(vapid.publicKey, "base64url");
    const pubKeyObj = crypto.createPublicKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x: pubRaw.subarray(1, 33).toString("base64url"),
        y: pubRaw.subarray(33, 65).toString("base64url")
      },
      format: "jwk"
    });
    const sigOk = crypto.verify(
      "sha256",
      Buffer.from(`${hB64}.${pB64}`),
      { key: pubKeyObj, dsaEncoding: "ieee-p1363" },
      Buffer.from(sigB64, "base64url")
    );
    assert.equal(sigOk, true, "VAPID ES256 JWT signature must verify cleanly");
    assert.equal(typeof createWebPushTransport().send, "function");
  } finally {
    await new Promise(done => mockPushServer.close(done));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("F2 图标生成与静态 PWA 构建包校验", () => {
  const tmpOut = makeTempDir("campus-f2-pwa-");
  try {
    const built = buildPwaBundle({ outDir: tmpOut, relayBase: "https://relay.example.test" });
    for (const file of ["index.html", "manifest.webmanifest", "sw.js", "app.js", "crypto.js", "idb.js", "styles.css", "mark.svg", "icon-180.png", "icon-192.png", "icon-512.png", "config.json"]) {
      assert.ok(built.files.includes(file), "missing " + file);
      assert.ok(fs.existsSync(path.join(tmpOut, file)));
    }

    for (const size of [180, 192, 512]) {
      const png = fs.readFileSync(path.join(tmpOut, `icon-${size}.png`));
      assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      assert.equal(png.readUInt32BE(16), size);
      assert.equal(png.readUInt32BE(20), size);
      assert.equal(png[25], 2, "RGB opaque PNG without transparency for iOS apple-touch-icon");
    }

    const manifest = JSON.parse(fs.readFileSync(path.join(tmpOut, "manifest.webmanifest"), "utf8"));
    assert.equal(manifest.display, "standalone");
    assert.equal(manifest.name, "校园时间轴");
    assert.equal(manifest.start_url, "./");

    const cfg = JSON.parse(fs.readFileSync(path.join(tmpOut, "config.json"), "utf8"));
    assert.equal(cfg.relayBase, "https://relay.example.test");
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test("F2 Service Worker 推送展示、恶意跳转拦截与同源点击路由测试", async () => {
  const swCode = fs.readFileSync(path.resolve(__dirname, "..", "pwa", "sw.js"), "utf8");
  const listeners = new Map();
  const shownNotifications = [];
  const savedEvents = [];
  const openedWindows = [];
  const focusedClients = [];
  const navigatedClients = [];
  const postedMessages = [];

  const mockClientsList = [];
  const sandbox = {
    URL,
    Date,
    Promise,
    Response,
    importScripts: () => {},
    location: { origin: "https://campus.example.test" },
    registration: {
      scope: "https://campus.example.test/pwa/",
      async showNotification(title, options) {
        shownNotifications.push({ title, options });
      }
    },
    clients: {
      async matchAll() { return mockClientsList; },
      async openWindow(url) { openedWindows.push(url); },
      async claim() {}
    },
    caches: {
      async open() { return { add: async () => {}, match: async () => null, put: async () => {} }; },
      async keys() { return []; },
      async delete() {}
    },
    CampusF2Db: {
      formatBeijingTime: () => "2027-01-03 01:45:00 (北京时间)",
      async saveEvent(rec) { savedEvents.push(rec); return { record: rec, wasDuplicate: false }; },
      async setMeta() {}
    },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    skipWaiting: async () => {}
  };
  sandbox.self = sandbox;
  vm.runInNewContext(swCode, sandbox, { filename: "pwa/sw.js" });

  // 1. Valid synthetic push payload (including attempted malicious URL field which must be ignored!)
  let waitPromise;
  listeners.get("push")({
    data: {
      json: () => ({
        eventId: "f2-evt-safe-123",
        title: "高等数学 · 作业即将截止",
        body: "第十二章积分练习将在今晚 23:59 截止，剩余 2 小时，尚未完成。",
        url: "https://evil.phishing.example/steal"
      })
    },
    waitUntil(p) { waitPromise = p; }
  });
  await waitPromise;

  assert.equal(shownNotifications.length, 1);
  assert.equal(shownNotifications[0].title, "高等数学 · 作业即将截止");
  assert.equal(shownNotifications[0].options.tag, "f2-evt-safe-123");
  assert.equal(savedEvents.length, 1);
  assert.equal(savedEvents[0].eventId, "f2-evt-safe-123");

  // 2. Notification click when PWA is closed -> opens strictly same-origin detail URL
  let closed = false;
  listeners.get("notificationclick")({
    notification: {
      data: shownNotifications[0].options.data,
      close() { closed = true; }
    },
    waitUntil(p) { waitPromise = p; }
  });
  await waitPromise;
  assert.equal(closed, true);
  assert.equal(openedWindows.length, 1);
  assert.equal(openedWindows[0], "https://campus.example.test/pwa/?view=detail&eventId=f2-evt-safe-123");

  // 3. Malicious eventId in notification click must be sanitized and stay strictly same-origin
  listeners.get("notificationclick")({
    notification: {
      data: { eventId: "https://evil.example/../../hack" },
      close() {}
    },
    waitUntil(p) { waitPromise = p; }
  });
  await waitPromise;
  assert.equal(openedWindows.length, 2);
  assert.ok(openedWindows[1].startsWith("https://campus.example.test/pwa/?view=detail&eventId=f2-fallback-"));

  // 4. Malformed push payload STILL displays visible notification (protects iOS permission from revocation)
  listeners.get("push")({
    data: {
      json() { throw new Error("corrupt json"); },
      text() { return ""; }
    },
    waitUntil(p) { waitPromise = p; }
  });
  await waitPromise;
  assert.equal(shownNotifications.length, 2);

  // 5. Notification click when PWA window is already open -> focuses and navigates existing window
  mockClientsList.push({
    url: "https://campus.example.test/pwa/",
    postMessage(msg) { postedMessages.push(msg); },
    async focus() { focusedClients.push(this.url); },
    async navigate(u) { navigatedClients.push(u); }
  });
  listeners.get("notificationclick")({
    notification: {
      data: { eventId: "f2-evt-safe-123" },
      close() {}
    },
    waitUntil(p) { waitPromise = p; }
  });
  await waitPromise;
  assert.equal(focusedClients.length, 1);
  assert.equal(postedMessages[0].type, "F2_OPEN_EVENT");
  assert.equal(postedMessages[0].eventId, "f2-evt-safe-123");
  assert.equal(navigatedClients[0], "https://campus.example.test/pwa/?view=detail&eventId=f2-evt-safe-123");
});

test("F2 公开范围检查兼容性：generateIconPng 不在仓库产生二进制，中继速率限制生效", () => {
  const png = generateIconPng(180);
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");

  const core = createRelayCore();
  for (let i = 0; i < 15; i++) {
    assert.equal(core.getOffer("0".repeat(32), "198.51.100.7").status, 404);
  }
  assert.equal(core.getOffer("0".repeat(32), "198.51.100.7").status, 429);
});
