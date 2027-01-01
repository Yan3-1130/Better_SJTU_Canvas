"use strict";
// Real multi-process & companion browser integration suite for SYNC-001-E:
// 1. Real detached Node.js background process short-cycle experiment (browser completely closed):
//    - Starts detached daemon against local mock Canvas & AI 好课 HTTP servers
//    - Verifies duplicate `start` keeps single instance
//    - Evolves from 0 tasks -> newly published urgent assignment -> automatically collects, builds HTML/JSON,
//      normalizes into personal-state.json, and delivers notification without any browser or manual command
//    - Runs `stop` and verifies zero lingering daemon/test processes and no further rounds after stop
// 2. Companion web UI live two-way sync (Playwright headless Chromium):
//    - Opens companion page while daemon runs
//    - Daemon fetches a new urgent assignment in background -> open companion page updates automatically via SSE without reload
//    - User clicks complete mark & adjusts digest preference in UI -> backend personal-state.json immediately reflects done=true
//    - Verifies browser window.Notification is NEVER invoked in companion mode (single notification owner = Node backend)

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");

const Campus = require("../app/campus.js");
const { isPidAlive } = require("../collector/session.cjs");
const {
  createDaemon,
  startDaemonDetached,
  stopDaemonProcess,
  queryDaemonStatus
} = require("../collector/daemon.cjs");

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function startLocalMockSchoolServers(t) {
  // Re-reading this fixture must not move the deadline on every poll.
  const dueIso = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
  const serverState = {
    publishUrgentAssignment: false,
    canvasHits: 0,
    aiHits: 0
  };

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    let raw = "";
    for await (const c of req) raw += c.toString("utf8");

    // Canvas API routes
    if (u.pathname.startsWith("/api/v1/")) {
      serverState.canvasHits++;
      if ((req.headers.authorization || "") !== "Bearer MOCK_CANVAS_TOKEN") {
        res.writeHead(401, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ errors: [{ message: "unauthorized" }] }));
      }
      if (u.pathname === "/api/v1/users/self") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ id: 1001 }));
      }
      if (u.pathname === "/api/v1/dashboard/dashboard_cards" || u.pathname === "/api/v1/courses") {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify([
          { id: 301, name: "机械控制工程", shortName: "机械控制工程", enrollmentType: "StudentEnrollment", enrollments: [{ type: "student" }] }
        ]));
      }
      if (u.pathname === "/api/v1/courses/301/assignments") {
        const list = serverState.publishUrgentAssignment
          ? [{
              id: 7001,
              name: "系统频域分析紧急练习（模拟数据）",
              due_at: dueIso,
              submission_types: ["online_upload"],
              submission: { workflow_state: "unsubmitted" }
            }]
          : [];
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify(list));
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end("[]");
    }

    // AI 好课 API routes
    serverState.aiHits++;
    const ok = data => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: 200, msg: "ok", data }));
    };
    if (u.pathname === "/api/auth/queryCurrentUserInfo") return ok({ roles: ["student"], token: "MOCK_AI_TOKEN", ticket: "MOCK_TICKET" });
    if (u.pathname === "/api/auth/getTicket") return ok({ data: "MOCK_TICKET" });
    if (u.pathname === "/api/teach/instance/listMyClass") {
      return ok({ teachClassResponseList: [{ classId: 801, instanceId: 1, instanceName: "机械控制工程" }] });
    }
    if (u.pathname === "/api/learn/bulletin/queryClassBulletin") {
      return ok({ pageNo: 1, pageCount: 0, totalRowCount: 0, rowList: [] });
    }
    if (u.pathname === "/api/learn/task/listTask") {
      return ok({ pageNo: 1, pageCount: 0, totalRowCount: 0, rowList: [] });
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise(r => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, serverState };
}

test("真实独立守护进程短周期实验：无浏览器运行、重复启动单实例保护、自动发现新紧急作业并投递、停止后零残留进程", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "campus-e-proc-"));
  const stateDir = path.join(root, "state");
  const outputDir = path.join(root, "output");
  const envFile = path.join(root, "mock.env");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(outputDir, { recursive: true });

  const { origin, serverState } = await startLocalMockSchoolServers(t);

  // Redirect Canvas & AI好课 origins in isolated child process via envFile + env vars?
  // Let's make sure sync.cjs / canvas-http / aihaoke-http honor SJTU_CANVAS_ORIGIN / SJTU_AIHAOKE_ORIGIN if provided, or check how origins are passed!
  fs.writeFileSync(
    envFile,
    `SJTU_CANVAS_TOKEN=MOCK_CANVAS_TOKEN\nSJTU_AIHAOKE_TOKEN=MOCK_AI_TOKEN\n`,
    "utf8"
  );

  let daemonPid = null;
  t.after(async () => {
    try { await stopDaemonProcess({ stateDir, outputDir }); } catch {}
    if (daemonPid && isPidAlive(daemonPid)) {
      try { process.kill(daemonPid, "SIGKILL"); } catch {}
    }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  });

  const childEnv = {
    CAMPUS_STATE_DIR: stateDir,
    CAMPUS_TEST_CANVAS_ORIGIN: origin,
    CAMPUS_TEST_AIHAOKE_ORIGIN: origin
  };

  // 1. Start real detached Node background process (600ms sync cycle, 300ms tick cycle, mock notify channel so real desktop isn't spammed)
  const firstStart = await startDaemonDetached({
    stateDir,
    outputDir,
    envFile,
    syncIntervalMs: 600,
    tickIntervalMs: 300,
    notifyMode: "mock",
    env: childEnv
  });
  assert.equal(firstStart.ok, true);
  assert.equal(firstStart.alreadyRunning, false);
  assert.ok(Number.isInteger(firstStart.pid) && firstStart.pid > 0);
  daemonPid = firstStart.pid;
  assert.equal(isPidAlive(daemonPid), true);

  // 2. Duplicate start must NOT spawn a second daemon instance
  const secondStart = await startDaemonDetached({
    stateDir,
    outputDir,
    envFile,
    syncIntervalMs: 600,
    tickIntervalMs: 300,
    notifyMode: "mock",
    env: childEnv
  });
  assert.equal(secondStart.alreadyRunning, true);
  assert.equal(secondStart.pid, daemonPid);

  // Wait for first background round (no assignments yet)
  for (let i = 0; i < 30; i++) {
    if (fs.existsSync(path.join(outputDir, "校园消息.json"))) break;
    await sleep(100);
  }
  assert.ok(fs.existsSync(path.join(outputDir, "校园消息.json")), "独立后台进程应在无浏览器时自动生成快照");

  // 3. Now teacher publishes a new urgent assignment while browser remains completely closed!
  serverState.publishUrgentAssignment = true;

  let acceptedEntry = null;
  for (let i = 0; i < 40; i++) {
    const st = await queryDaemonStatus({ stateDir, outputDir, envFile });
    if ((st.notifications.summary?.counts?.accepted || 0) >= 1) {
      const pState = JSON.parse(fs.readFileSync(path.join(stateDir, "personal-state.json"), "utf8"));
      acceptedEntry = Object.values(pState.deliveries || {}).find(d => d.status === "accepted" && d.target === "cv-301-assignments-7001");
      if (acceptedEntry) break;
    }
    await sleep(120);
  }

  assert.ok(acceptedEntry, "无浏览器运行时，独立后台进程应自动发现新增紧急作业并完成通知通道受理");
  assert.match(acceptedEntry.title, /系统频域分析紧急练习/);

  // 4. Stop background daemon cleanly -> verify zero lingering process and no more HTTP hits after stop
  const stopped = await stopDaemonProcess({ stateDir, outputDir });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.wasRunning, true);
  assert.equal(stopped.stoppedPid, daemonPid);
  assert.equal(isPidAlive(daemonPid), false, "停止后台后原守护进程必须彻底退出，零残留");

  const hitsAtStop = serverState.canvasHits;
  await sleep(900);
  assert.equal(serverState.canvasHits, hitsAtStop, "停止后台后不得继续产生任何自动采集请求");
});

test("配套页面实时双向同步与通知归属：后台获新消息页面自动更新、页面标记完成同步回后台、网页不重复触发浏览器 Notification", async t => {
  let playwright;
  try {
    playwright = require("playwright");
  } catch {
    t.skip("当前 NODE_PATH 未加载 Playwright，跳过配套网页浏览器交互验证");
    return;
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "campus-e-ui-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, "state");
  const outputDir = path.join(root, "output");

  const { origin, serverState } = await startLocalMockSchoolServers(t);
  const backendNotifications = [];

  const daemon = createDaemon({
    stateDir,
    outputDir,
    env: {},
    loadDotEnv: false,
    useRotatedStore: false,
    credentials: { canvasToken: "MOCK_CANVAS_TOKEN", aihaokeToken: "MOCK_AI_TOKEN" },
    canvasOrigin: origin,
    aihaokeOrigin: origin,
    syncIntervalMs: 60000,
    tickIntervalMs: 60000,
    immediateSync: true,
    notifyFn: async (_payload, entry) => {
      backendNotifications.push(entry.target);
      return { ok: true, channel: "mock" };
    }
  });

  const started = await daemon.start();
  t.after(() => daemon.stop());

  const browser = await playwright.chromium.launch({
    channel: process.env.CAMPUS_TEST_BROWSER || "chromium",
    headless: true
  });
  t.after(() => browser.close());

  const page = await browser.newPage({ timezoneId: "Asia/Shanghai", locale: "zh-CN", viewport: { width: 1280, height: 820 } });
  let webNotificationCount = 0;
  await page.addInitScript(() => {
    window.__webNotifyCalls = 0;
    class SpyNotification {
      static get permission() { return "granted"; }
      static async requestPermission() { return "granted"; }
      constructor() { window.__webNotifyCalls++; }
      close() {}
    }
    window.Notification = SpyNotification;
  });

  await page.goto(started.openUrl);
  await page.locator("#context").filter({ hasText: "本机后台自动运行中" }).waitFor({ timeout: 5000 });

  // Initially no urgent assignment yet; now teacher publishes urgent assignment and daemon runs a background sync!
  // DO NOT reload page or import JSON — page must update automatically via SSE!
  serverState.publishUrgentAssignment = true;
  await daemon.triggerSync();

  await page.locator("#feed .title").filter({ hasText: "系统频域分析紧急练习" }).waitFor({ timeout: 5000 });
  // A first run after 20:00 Beijing time can also produce today's digest.
  await daemon.triggerSync();
  assert.deepEqual(backendNotifications.filter(target => target !== "digest"),
    ["cv-301-assignments-7001"], "重复同步后仍应只有目标作业的一次独立提醒");
  assert.ok(backendNotifications.filter(target => target === "digest").length <= 1,
    "当日简报不可重复");

  webNotificationCount = await page.evaluate(() => window.__webNotifyCalls);
  assert.equal(webNotificationCount, 0, "配套页面在连接本机后台时绝不能重复调用浏览器 Notification");

  // User marks the urgent assignment completed in the companion web page!
  await page.locator("#feed .mark").first().click();
  await page.locator("#feed .feed-item.completed").waitFor({ timeout: 5000 });

  // Verify backend personal-state.json immediately reflects localDone=true!
  const backendStateAfterToggle = await daemon.store.getState();
  const syncedTask = Campus.active(backendStateAfterToggle).find(x => x.id === "cv-301-assignments-7001");
  assert.ok(syncedTask && syncedTask.done && syncedTask.localDone, "用户在页面标记完成后，后台状态必须立即同步为已完成");

  // User updates digest time preference in UI -> backend immediately receives new digestTime
  await page.locator('[data-act="settings"]').first().click();
  await page.locator('#prefs [name="time"]').fill("21:15");
  await page.locator("#prefs [type=submit]").click();
  await page.locator("#panel").waitFor({ state: "hidden", timeout: 5000 });

  const backendStateAfterPrefs = await daemon.store.getState();
  assert.equal(backendStateAfterPrefs.digestTime, "21:15", "用户在页面修改提醒偏好后，后台必须同步生效");
});
