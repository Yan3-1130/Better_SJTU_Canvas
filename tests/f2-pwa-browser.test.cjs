"use strict";
// Browser E2E tests for F2 PWA: iOS Home Screen guide, unsupported environment, permission denial,
// real browser Web Crypto E2E pairing with PC client, detail view rendering, and unpairing.
// Skips cleanly when Playwright is not yet installed (e.g., CI pre-npm-ci core test phase).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const { createF2Store } = require("../tools/f2/state-store.cjs");
const { startPairingSession, pollPairingOnce } = require("../tools/f2/pairing-client.cjs");
const { startLocalPreviewServer } = require("../tools/f2/build-pwa.cjs");

function tryLoadPlaywright() {
  try {
    return require("playwright");
  } catch {
    return null;
  }
}

function makeFakeAppleSubscription() {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = privateKey.export({ format: "jwk" });
  const p256dh = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x, "base64url"),
    Buffer.from(jwk.y, "base64url")
  ]).toString("base64url");
  const auth = crypto.randomBytes(16).toString("base64url");
  return {
    endpoint: "https://web.push.apple.com/Qmock-playwright-iphone-14-pro",
    expirationTime: null,
    keys: { p256dh, auth }
  };
}

test("F2 PWA 浏览器端到端：iOS 主屏幕引导、拒绝恢复、加密配对、详情页与解除配对", async t => {
  const pw = tryLoadPlaywright();
  if (!pw) {
    t.skip("Playwright 未安装，跳过 F2 浏览器 E2E 测试");
    return;
  }

  let browser;
  try {
    browser = await pw.chromium.launch({
      channel: process.env.CAMPUS_TEST_BROWSER || "chromium",
      headless: true
    });
  } catch (err) {
    t.skip("无可用测试浏览器：" + err.message);
    return;
  }
  t.after(() => browser.close());

  const preview = await startLocalPreviewServer();
  t.after(() => preview.close());

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "campus-f2-pw-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const store = createF2Store({ stateDir: tmpDir });

  // Scenario A: iPhone Safari non-standalone -> shows Add to Home Screen guide + prefilled code
  {
    const ctx = await browser.newContext({
      viewport: { width: 393, height: 852 },
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1"
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.goto(`${preview.baseUrl}/?code=K7M4-9P2X`);
    await page.locator("#iosInstallView").waitFor({ state: "visible" });
    assert.equal(await page.locator("#iosPrefillCode").textContent(), "K7M4-9P2X");
    assert.equal(await page.locator("#pairView").isVisible(), false);
    assert.deepEqual(errors, []);
    await ctx.close();
  }

  // Scenario B: Unsupported browser (no PushManager) -> clear diagnostic card
  {
    const ctx = await browser.newContext({ viewport: { width: 393, height: 852 } });
    await ctx.addInitScript(() => {
      delete window.PushManager;
    });
    const page = await ctx.newPage();
    await page.goto(preview.baseUrl);
    await page.locator("#unsupportedView").waitFor({ state: "visible" });
    assert.match(await page.locator("#unsupportedTitle").textContent(), /Web Push/);
    await ctx.close();
  }

  // Scenario C: Permission denied -> shows iOS recovery steps and never prompts automatically
  {
    const ctx = await browser.newContext({
      viewport: { width: 393, height: 852 },
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148"
    });
    await ctx.addInitScript(() => {
      Object.defineProperty(window.navigator, "standalone", { value: true });
      Object.defineProperty(window, "Notification", {
        value: {
          permission: "denied",
          requestPermission: async () => "denied"
        },
        configurable: true
      });
    });
    const page = await ctx.newPage();
    await page.goto(preview.baseUrl);
    await page.locator("#deniedView").waitFor({ state: "visible" });
    assert.match(await page.locator("#deniedSteps").textContent(), /设置.*通知.*校园时间轴/);
    await ctx.close();
  }

  // Scenario D: Full E2E pairing in Standalone iOS PWA + Detail Page + Unpair
  {
    const session = await startPairingSession({
      store,
      relayUrl: preview.baseUrl,
      pwaUrl: preview.baseUrl + "/",
      ttlSeconds: 300,
      allowLocalHttp: true
    });
    const fakeSub = makeFakeAppleSubscription();

    const ctx = await browser.newContext({
      viewport: { width: 393, height: 852 },
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148"
    });
    await ctx.addInitScript(subData => {
      const readCalls = () => JSON.parse(sessionStorage.getItem("__f2Calls") || '{"requestPermCount":0,"subscribeCount":0,"unsubscribeCount":0}');
      const saveCalls = c => sessionStorage.setItem("__f2Calls", JSON.stringify(c));
      const getStoredSub = () => sessionStorage.getItem("__f2HasSub") === "1" ? {
        endpoint: subData.endpoint,
        keys: subData.keys,
        toJSON: () => subData,
        async unsubscribe() {
          const c = readCalls();
          c.unsubscribeCount++;
          saveCalls(c);
          sessionStorage.removeItem("__f2HasSub");
          return true;
        }
      } : null;
      window.__f2GetCalls = readCalls;

      Object.defineProperty(window.navigator, "standalone", { value: true });
      Object.defineProperty(window, "Notification", {
        value: {
          get permission() { return sessionStorage.getItem("__f2Perm") || "default"; },
          async requestPermission() {
            const c = readCalls();
            c.requestPermCount++;
            saveCalls(c);
            sessionStorage.setItem("__f2Perm", "granted");
            return "granted";
          }
        },
        configurable: true
      });

      const fakeReg = {
        scope: location.origin + "/",
        pushManager: {
          async getSubscription() { return getStoredSub(); },
          async subscribe(opts) {
            const c = readCalls();
            c.subscribeCount++;
            saveCalls(c);
            if (!opts?.userVisibleOnly || !(opts?.applicationServerKey instanceof Uint8Array) || opts.applicationServerKey.length !== 65) {
              throw new Error("invalid subscribe options");
            }
            sessionStorage.setItem("__f2HasSub", "1");
            return getStoredSub();
          }
        }
      };

      Object.defineProperty(navigator, "serviceWorker", {
        value: {
          register: async () => fakeReg,
          getRegistration: async () => fakeReg,
          ready: Promise.resolve(fakeReg),
          addEventListener: () => {}
        },
        configurable: true
      });
    }, fakeSub);

    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.goto(preview.baseUrl);
    await page.locator("#pairView").waitFor({ state: "visible" });

    // Permission MUST NOT be requested on page load
    assert.equal(await page.evaluate(() => window.__f2GetCalls().requestPermCount), 0);

    // Enter 8-char code & verify confirmCode matches PC
    await page.locator("#pairCodeInput").fill(session.formattedCode);
    await page.locator("#lookupOfferBtn").click();
    await page.locator("#confirmStep").waitFor({ state: "visible" });
    assert.equal(await page.locator("#confirmCodeValue").textContent(), session.confirmCode);

    // Click single-gesture button -> grants notification, subscribes, E2E-encrypts reply to relay
    await page.locator("#grantAndPairBtn").click();
    await page.locator("#pairedView").waitFor({ state: "visible" });
    const calls = await page.evaluate(() => window.__f2GetCalls());
    assert.equal(calls.requestPermCount, 1);
    assert.equal(calls.subscribeCount, 1);

    // PC polls relay -> decrypts and saves device!
    const polled = await pollPairingOnce({ session, store });
    assert.equal(polled.status, "completed");
    assert.equal(polled.device.confirmCode, session.confirmCode);
    assert.equal(polled.device.subscription.endpoint, fakeSub.endpoint);

    // Seed a received synthetic event in IndexedDB & verify detail view routing
    await page.evaluate(async () => {
      await window.CampusF2Db.saveEvent({
        eventId: "f2-e2e-detail-99",
        isSynthetic: true,
        title: "高等数学 · 作业即将截止",
        body: "第十二章积分练习将在今晚 23:59 截止，剩余 2 小时，尚未完成。",
        course: "高等数学",
        deadlineText: "今晚 23:59（北京时间）",
        remainingText: "剩余 2 小时",
        statusText: "尚未完成",
        sourceLabel: "合成测试提醒（非真实课程）",
        sentAtMs: Date.now() - 1200,
        sentAtBjt: "2027-01-03 21:59:00 (北京时间)",
        receivedAtMs: Date.now(),
        receivedAtBjt: "2027-01-03 21:59:01 (北京时间)"
      });
    });

    await page.goto(`${preview.baseUrl}/?view=detail&eventId=f2-e2e-detail-99`);
    await page.locator("#detailView").waitFor({ state: "visible" });
    assert.equal(await page.locator("#detailEventId").textContent(), "f2-e2e-detail-99");
    assert.equal(await page.locator("#detailTitle").textContent(), "高等数学 · 作业即将截止");
    assert.match(await page.locator("#detailBody").textContent(), /第十二章积分练习/);

    // Return home & unpair -> calls subscription.unsubscribe() and returns to pair view
    await page.locator("#backHomeBtn").click();
    await page.locator("#pairedView").waitFor({ state: "visible" });
    await page.locator("#unpairBtn").click();
    await page.locator("#pairView").waitFor({ state: "visible" });
    assert.equal(await page.evaluate(() => window.__f2GetCalls().unsubscribeCount), 1);

    // Zero horizontal overflow on iPhone 14 Pro viewport
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    assert.equal(overflow, false);
    assert.deepEqual(errors, []);
    await ctx.close();
  }
});
