"use strict";
// Comprehensive deterministic automated test suite for SYNC-001-E (injectable FakeClock + isolated sandboxes).
// Covers:
// - 14:00 urgent vs next-week normal assignment + 20:00 digest & 23:30 urgent assignment coexistence
// - Network outage exponential backoff with cap, offline local due reminders & digest while offline, recovery without duplicates
// - Notification failure retry, item completion/cancellation/reschedule invalidating queued retries, crash "sending" recovery
// - Restart persistence (personal settings, schedules, read/done marks, accepted notifications never resent)
// - Snapshot-published-but-callback-failed self-healing reconciliation
// - Manual refresh vs slow automatic sync concurrency serialization
// - Auth expiry one-shot notification, single-course license expiry non-escalation, token update auto-recovery
// - System sleep/wake jump detection & missed-round coalescing
// - Localhost companion HTTP/SSE security (loopback auth token, SameSite=Strict session cookie, cross-origin POST rejection, privacy hygiene)
// - Notification payload sanitization (sample block, score redaction, URL token stripping)

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const Campus = require("../app/campus.js");
const { STATUS } = require("../collector/session.cjs");
const { syncOnce } = require("../collector/sync.cjs");
const { sanitizeNotificationPayload, createNotifier } = require("../collector/notifier.cjs");
const { createStateStore } = require("../collector/store.cjs");
const { createDaemon } = require("../collector/daemon.cjs");
const { campus: createDStageFixture } = require("./sync-fixture.cjs");

function createFakeClock(initialMs) {
  let current = initialMs;
  let nextId = 1;
  const timers = new Map();

  return {
    now: () => current,
    setNow(ms) {
      current = ms;
    },
    advance(deltaMs) {
      current += deltaMs;
    },
    setTimer(fn, delayMs) {
      const id = nextId++;
      timers.set(id, { id, dueAt: current + Math.max(0, delayMs), fn });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    pendingCount: () => timers.size,
    // Step clock to due timers up to targetMs in chronological order
    async runUntil(targetMs) {
      while (true) {
        let earliest = null;
        for (const t of timers.values()) {
          if (t.dueAt <= targetMs && (!earliest || t.dueAt < earliest.dueAt || (t.dueAt === earliest.dueAt && t.id < earliest.id))) {
            earliest = t;
          }
        }
        if (!earliest) break;
        timers.delete(earliest.id);
        current = Math.max(current, earliest.dueAt);
        earliest.fn();
        await new Promise(r => setImmediate(r));
        await new Promise(r => setTimeout(r, 5));
      }
      current = Math.max(current, targetMs);
    },
    // Simulate OS sleep: jump wall clock straight to targetMs without firing intermediate ticks, then fire once on wake
    async jumpSleepTo(targetMs) {
      current = targetMs;
      const dueNow = [...timers.values()].filter(t => t.dueAt <= current).sort((a, b) => a.dueAt - b.dueAt);
      for (const t of dueNow) {
        if (!timers.has(t.id)) continue;
        timers.delete(t.id);
        t.fn();
        await new Promise(r => setImmediate(r));
        await new Promise(r => setTimeout(r, 10));
      }
    }
  };
}

function makeDirSandbox(t, prefix = "campus-e-daemon-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, "state");
  const outputDir = path.join(root, "output");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(outputDir, { recursive: true });
  return { root, stateDir, outputDir };
}

function makeCanvasPack(time, assignments = [], notices = []) {
  return {
    provider: "canvas",
    time,
    courses: [{ id: 81, name: "高等数学" }, { id: 82, name: "机械设计" }],
    assignments,
    notices,
    events: [],
    planned: [],
    todo: [],
    missingSubmissions: [],
    errors: [],
    coverage: { status: "complete", gaps: [], warnings: [], sources: [] }
  };
}

function makeAiResult(time, tasksByClass = {}) {
  const courses = [];
  const packs = [];
  const bulletinPacks = [];
  for (const [cidStr, tasks] of Object.entries(tasksByClass)) {
    const aiCourseId = Number(cidStr);
    const hasTasks = tasks.length > 0;
    courses.push({
      aiCourseId,
      canvasCourseId: 81,
      courseName: "高等数学",
      mappingStatus: "matched",
      taskStatus: hasTasks ? "ok" : "empty",
      totalTasks: tasks.length,
      bulletinStatus: "empty",
      totalBulletins: 0,
      coverageStatus: "ok"
    });
    if (hasTasks) {
      packs.push({
        aiCourseId,
        key: "learning-" + aiCourseId,
        pack: {
          provider: "learning",
          course: aiCourseId,
          canvasCourseId: 81,
          name: "高等数学",
          time,
          total: tasks.length,
          tasks
        }
      });
    }
  }
  return {
    courses,
    packs,
    bulletinPacks,
    coverage: [{ canvasCourseId: 81, mappingStatus: "matched", aiClassId: 71, discoveryStatus: "enabled" }],
    discoveryMode: "cached",
    renewed: false,
    hasTicket: true
  };
}

test("1. 时间与偏好全链路：14:00 发现今晚 21:00 作业立即通知，下周作业进 20:00 简报，20:00 新发现 23:30 作业同时提醒且重启不重发", async t => {
  const sb = makeDirSandbox(t, "campus-e-time-");
  const day = "2026-12-30";
  const at = hm => Campus.stamp(day, hm);
  const clock = createFakeClock(at("14:00"));
  const sentNotifications = [];

  let remoteAiTasks = [
    { taskId: 101, taskName: "今晚高数必做题", requireFlag: 1, doneFlag: 0, endTime: "2026-12-30 21:00:00" },
    { taskId: 102, taskName: "下周高数大作业", requireFlag: 1, doneFlag: 0, endTime: "2027-01-06 20:00:00" }
  ];

  const daemon = createDaemon({
    stateDir: sb.stateDir,
    outputDir: sb.outputDir,
    env: {},
    loadDotEnv: false,
    useRotatedStore: false,
    credentials: { canvasToken: "TOK_C", aihaokeToken: "TOK_A" },
    clock,
    enableServer: false,
    immediateSync: false,
    notifyFn: async payload => {
      sentNotifications.push({ ...payload, sentAt: clock.now() });
      return { ok: true, channel: "mock" };
    },
    canvasReader: async opts => makeCanvasPack(opts.now),
    learningCollector: async opts => makeAiResult(opts.now, { 71: remoteAiTasks })
  });

  await daemon.start();
  t.after(() => daemon.stop());

  // 14:00 automatic sync round discovers both tasks
  await daemon.triggerSync();
  assert.equal(sentNotifications.length, 1, "14:00 应仅对今晚 21:00 截止的紧急作业立即发通知，下周作业不单独打扰");
  assert.match(sentNotifications[0].title, /今晚高数必做题/);
  assert.match(sentNotifications[0].body, /21:00/);

  // User marks Tonight's 21:00 assignment completed at 16:00 -> 18:00 (3h window) MUST NOT nag!
  clock.setNow(at("16:00"));
  await daemon.store.applyAction({ type: "toggle", id: "ai-71-101" }, clock.now());

  clock.setNow(at("18:15"));
  await daemon.runTick();
  assert.equal(sentNotifications.length, 1, "用户标记完成后，进入 3 小时窗口也不再催促");

  // At 20:00, teacher publishes a brand-new assignment due tonight at 23:30 right when daily digest is due!
  remoteAiTasks = [
    ...remoteAiTasks,
    { taskId: 103, taskName: "当晚加急实验报告", requireFlag: 1, doneFlag: 0, endTime: "2026-12-30 23:30:00" }
  ];
  clock.setNow(at("20:00"));
  await daemon.triggerSync();

  // Both daily digest AND the 23:30 urgent assignment must be sent at 20:00!
  assert.equal(sentNotifications.length, 3, "20:00 应同时发送今日简报（含下周大作业更新）和当晚 23:30 截止的新紧急作业");
  const titlesAt20 = sentNotifications.slice(1).map(n => n.title);
  assert.ok(titlesAt20.some(x => x.includes("每日简报")), "应包含每日简报通知");
  assert.ok(titlesAt20.some(x => x.includes("当晚加急实验报告")), "应立即包含当晚 23:30 紧急作业通知");

  const stAt20 = await daemon.store.getState();
  assert.equal(stAt20.reports.length, 1);
  assert.ok(stAt20.reports[0].updates.some(u => u.id === "ai-71-102"), "下周截止的普通作业应出现在今日简报新增事项中");

  // Stop daemon and restart at 20:05 -> must retain personal state, completed mark, digest & accepted records with ZERO duplicate notifications!
  await daemon.stop();
  clock.setNow(at("20:05"));

  const daemonRestarted = createDaemon({
    stateDir: sb.stateDir,
    outputDir: sb.outputDir,
    env: {},
    loadDotEnv: false,
    useRotatedStore: false,
    credentials: { canvasToken: "TOK_C", aihaokeToken: "TOK_A" },
    clock,
    enableServer: false,
    immediateSync: false,
    notifyFn: async payload => {
      sentNotifications.push({ ...payload, sentAt: clock.now() });
      return { ok: true, channel: "mock" };
    },
    canvasReader: async opts => makeCanvasPack(opts.now),
    learningCollector: async opts => makeAiResult(opts.now, { 71: remoteAiTasks })
  });
  await daemonRestarted.start();
  t.after(() => daemonRestarted.stop());

  await daemonRestarted.triggerSync();
  await daemonRestarted.runTick();
  assert.equal(sentNotifications.length, 3, "程序重启后重跑同步和 tick 绝不重复发送已成功的简报或作业通知");
  const restoredState = await daemonRestarted.store.getState();
  assert.equal(Campus.active(restoredState).find(x => x.id === "ai-71-101").localDone, true, "重启后保留用户的本地完成标记");
});

test("2. 断网退避与离线到点提醒：全断网指数退避有上限，离线期间已知任务与简报准点提醒，恢复后清零退避且不重发", async t => {
  const sb = makeDirSandbox(t, "campus-e-offline-");
  const day = "2026-12-30";
  const at = hm => Campus.stamp(day, hm);
  const clock = createFakeClock(at("12:00"));
  const sent = [];
  let networkDown = false;

  // Task due at 17:00 (5 hours away -> in "final" 3-hour reminder mode, won't fire at 12:00, MUST fire at 14:00 even if offline!)
  const daemon = createDaemon({
    stateDir: sb.stateDir,
    outputDir: sb.outputDir,
    env: {},
    loadDotEnv: false,
    useRotatedStore: false,
    credentials: { canvasToken: "TOK_C", aihaokeToken: "TOK_A" },
    clock,
    enableServer: false,
    immediateSync: false,
    syncIntervalMs: 15 * 60 * 1000,
    tickIntervalMs: 60 * 1000,
    baseBackoffMs: 5 * 60 * 1000,
    maxBackoffMs: 20 * 60 * 1000,
    notifyFn: async payload => {
      sent.push({ ...payload, at: clock.now() });
      return { ok: true, channel: "mock" };
    },
    canvasReader: async opts => {
      if (networkDown) throw new TypeError("fetch failed: ENETUNREACH");
      return makeCanvasPack(opts.now, [
        { id: 501, course: 82, title: "机械设计图纸提交", types: ["online_upload"], state: "unsubmitted", due: "2026-12-30T09:00:00Z" } // 17:00 CST
      ]);
    },
    learningCollector: async opts => makeAiResult(opts.now, {})
  });

  await daemon.start();
  t.after(() => daemon.stop());
  await daemon.store.applyAction({ type: "prefs", time: "20:00", reminder: "final", notifications: true }, clock.now());

  // 12:00 online sync succeeds; task is 5h away so 0 alerts at 12:00 under "final" (3h) mode
  const r1 = await daemon.triggerSync();
  assert.equal(r1.syncResult.status, STATUS.OK);
  assert.equal(sent.length, 0);

  // Network goes offline! Verify exponential backoff: 5m -> 10m -> 20m -> capped at 20m
  networkDown = true;
  clock.setNow(at("12:15"));
  await daemon.triggerSync();
  let st = await daemon.getStatus();
  assert.equal(st.schedule.consecutiveFailures, 1);
  assert.equal(st.schedule.inBackoff, true);
  assert.equal(st.schedule.nextSyncAt - clock.now(), 5 * 60 * 1000);

  clock.setNow(at("12:20"));
  await daemon.triggerSync();
  st = await daemon.getStatus();
  assert.equal(st.schedule.consecutiveFailures, 2);
  assert.equal(st.schedule.nextSyncAt - clock.now(), 10 * 60 * 1000);

  clock.setNow(at("12:30"));
  await daemon.triggerSync();
  st = await daemon.getStatus();
  assert.equal(st.schedule.consecutiveFailures, 3);
  assert.equal(st.schedule.nextSyncAt - clock.now(), 20 * 60 * 1000);

  clock.setNow(at("12:50"));
  await daemon.triggerSync();
  st = await daemon.getStatus();
  assert.equal(st.schedule.consecutiveFailures, 4);
  assert.equal(st.schedule.nextSyncAt - clock.now(), 20 * 60 * 1000, "退避时间应严格受 maxBackoffMs 上限约束");

  // While STILL completely offline at 14:00 (3 hours before 17:00 due), local tick MUST deliver urgent reminder on time!
  clock.setNow(at("14:00"));
  await daemon.runTick();
  assert.equal(sent.length, 1, "断网离线期间，已获取的任务到期进入 3 小时窗口仍须准点提醒");
  assert.match(sent[0].title, /机械设计图纸提交/);

  // Network recovers at 14:30 -> backoff clears, data remains intact, no duplicate notification!
  networkDown = false;
  clock.setNow(at("14:30"));
  const recovered = await daemon.triggerSync();
  assert.equal(recovered.syncResult.status, STATUS.OK);
  st = await daemon.getStatus();
  assert.equal(st.schedule.consecutiveFailures, 0);
  assert.equal(st.schedule.inBackoff, false);
  assert.equal(st.schedule.nextSyncAt - clock.now(), 15 * 60 * 1000);
  assert.equal(sent.length, 1, "网络恢复后不丢失记录且不重复推送已提醒任务");
});

test("3. 通知失败恢复、改期/取消停用旧待发、崩溃 sending 自愈及快照已发布但回调失败补对账", async t => {
  const sb = makeDirSandbox(t, "campus-e-retry-");
  const day = "2026-12-30";
  const at = hm => Campus.stamp(day, hm);
  const clock = createFakeClock(at("10:00"));
  let failNotifier = true;
  const delivered = [];

  let currentEndTime = "2026-12-30 12:00:00";
  let currentCancelled = false;

  const daemon = createDaemon({
    stateDir: sb.stateDir,
    outputDir: sb.outputDir,
    env: {},
    loadDotEnv: false,
    useRotatedStore: false,
    credentials: { canvasToken: "TOK_C", aihaokeToken: "TOK_A" },
    clock,
    enableServer: false,
    immediateSync: false,
    notifyFn: async payload => {
      if (failNotifier) throw new Error("WinRT channel temporarily busy");
      delivered.push({ ...payload, at: clock.now() });
      return { ok: true, channel: "mock" };
    },
    canvasReader: async opts => makeCanvasPack(opts.now),
    learningCollector: async opts => makeAiResult(opts.now, {
      71: [{ taskId: 201, taskName: "工程力学小测", requireFlag: 1, doneFlag: 0, cancelled: currentCancelled, endTime: currentEndTime }]
    })
  });

  await daemon.start();
  t.after(() => daemon.stop());

  // 10:00 sync: notification fails -> status="failed", deliveryError=true
  await daemon.triggerSync();
  assert.equal(delivered.length, 0);
  let state = await daemon.store.getState();
  assert.equal(state.deliveryError, true);
  const firstKey = Object.keys(state.deliveries)[0];
  assert.equal(state.deliveries[firstKey].status, "failed");

  // Teacher reschedules task from 12:00 to 16:00 BEFORE retry succeeds!
  // Old 12:00 failed delivery must become "superseded" and NEVER fire; only new moved reminder queues.
  currentEndTime = "2026-12-30 16:00:00";
  failNotifier = false;
  clock.setNow(at("10:15"));
  await daemon.triggerSync();

  state = await daemon.store.getState();
  assert.equal(state.deliveries[firstKey].status, "superseded", "作业改期后必须停用旧时间的待重试提醒");
  assert.equal(delivered.length, 1, "仅发送新时间的改期提醒");
  assert.match(delivered[0].title, /安排变更 · 工程力学小测/);
  assert.match(delivered[0].body, /16:00/);
  assert.equal(state.deliveryError, false);

  // Explicit cancellation stops any future 3-hour urgent reminder at 13:30
  currentCancelled = true;
  clock.setNow(at("11:00"));
  await daemon.triggerSync();
  clock.setNow(at("13:30"));
  await daemon.runTick();
  assert.equal(delivered.length, 1, "明确取消的任务进入原 3 小时窗口也不再催交");

  // Edge case from SYNC-001-D review: syncOnce published disk snapshot (built=true), THEN onPacks threw!
  // Daemon reconciliation must recover the published urgent assignment from disk without missing the alert!
  const sb2 = makeDirSandbox(t, "campus-e-cb-recover-");
  const delivered2 = [];
  const resWithThrowingCallback = await syncOnce({
    stateDir: sb2.stateDir,
    outputDir: sb2.outputDir,
    env: {},
    loadDotEnv: false,
    useRotatedStore: false,
    credentials: { canvasToken: "TOK_C", aihaokeToken: "TOK_A" },
    now: at("14:00"),
    canvasReader: async opts => makeCanvasPack(opts.now, [
      { id: 888, course: 81, title: "回调中断后恢复的紧急作业", types: ["online_upload"], state: "unsubmitted", due: "2026-12-30T13:00:00Z" } // 21:00 CST
    ]),
    learningCollector: async opts => makeAiResult(opts.now, {}),
    onPacks: async () => {
      throw new Error("Simulated crash inside onPacks after build succeeded");
    }
  });
  assert.equal(resWithThrowingCallback.built, true);
  assert.equal(resWithThrowingCallback.status, STATUS.ERROR);

  // Now daemon starts on that directory -> must automatically reconcile published 校园消息.json and send the urgent alert!
  const clock2 = createFakeClock(at("14:01"));
  const daemon2 = createDaemon({
    stateDir: sb2.stateDir,
    outputDir: sb2.outputDir,
    env: {},
    loadDotEnv: false,
    useRotatedStore: false,
    credentials: { canvasToken: "TOK_C", aihaokeToken: "TOK_A" },
    clock: clock2,
    enableServer: false,
    immediateSync: false,
    notifyFn: async payload => {
      delivered2.push(payload);
      return { ok: true, channel: "mock" };
    }
  });
  await daemon2.start();
  t.after(() => daemon2.stop());
  assert.equal(delivered2.length, 1, "快照已发布但回调失败重启后，必须从磁盘可信快照补合入并发送紧急提醒");
  assert.match(delivered2[0].title, /回调中断后恢复的紧急作业/);
});

test("4. 授权过期仅提醒一次、单课授权到期不误报重登、更新令牌恢复、休眠唤醒合并及慢同步并发互斥", async t => {
  const fixture = createDStageFixture(t);
  const clock = createFakeClock(Campus.stamp("2026-12-29", "10:00"));
  const sent = [];
  let tokenExpired = false;
  let slowDelayMs = 0;
  let concurrentActive = 0;
  let maxConcurrentObserved = 0;

  let currentCanvasToken = "CANVAS_TOKEN_V1";

  const wrappedFetch = async (url, init = {}) => {
    if (slowDelayMs > 0 && new URL(url).pathname.endsWith("/users/self")) {
      await new Promise(r => setTimeout(r, slowDelayMs));
    }
    if (tokenExpired && new URL(url).pathname.startsWith("/api/v1/")) {
      return new Response(JSON.stringify({ errors: [{ message: "Invalid access token" }] }), { status: 401 });
    }
    return fixture.options.fetch(url, init);
  };

  const customSyncFn = async opts => {
    concurrentActive++;
    maxConcurrentObserved = Math.max(maxConcurrentObserved, concurrentActive);
    try {
      return await syncOnce({
        ...opts,
        credentials: { canvasToken: currentCanvasToken, aihaokeToken: "AI_FIXTURE" },
        fetch: wrappedFetch,
        discoverer: fixture.options.discoverer
      });
    } finally {
      concurrentActive--;
    }
  };

  const daemon = createDaemon({
    ...fixture.options,
    clock,
    enableServer: false,
    immediateSync: false,
    syncFn: customSyncFn,
    notifyFn: async payload => {
      sent.push({ ...payload, at: clock.now() });
      return { ok: true, channel: "mock" };
    }
  });

  await daemon.start();
  t.after(() => daemon.stop());

  // 1) Initial discovery + sync succeeds
  fixture.data.round = 1;
  const first = await daemon.triggerSync();
  assert.equal(first.syncResult.status, STATUS.OK);
  const afterFirstCount = sent.length;
  assert.equal(afterFirstCount, 2); // Class 71 & 72 tasks due at 11:30

  // 2) Single-course license expired (class 71 returns 500 license error) -> partial, MUST NOT send reauth notification!
  fixture.data.license = true;
  clock.advance(15 * 60 * 1000);
  const licenseRound = await daemon.triggerSync();
  assert.equal(licenseRound.syncResult.status, STATUS.PARTIAL);
  assert.equal(licenseRound.syncResult.needsReauth, false);
  assert.equal(sent.filter(n => n.id.startsWith("reauth-")).length, 0, "单课授权到期绝不要求账号重新登录");
  fixture.data.license = false;

  // 3) Real Canvas account token expires -> sends ONE reauth notification; second poll short-circuits with ZERO duplicate alerts!
  tokenExpired = true;
  clock.advance(15 * 60 * 1000);
  const exp1 = await daemon.triggerSync();
  assert.equal(exp1.syncResult.status, STATUS.AUTH_EXPIRED);
  assert.equal(sent.filter(n => n.id.startsWith("reauth-")).length, 1, "账号凭证过期应主动提示一次");

  clock.advance(15 * 60 * 1000);
  const exp2 = await daemon.triggerSync();
  assert.equal(exp2.syncResult.status, STATUS.AUTH_EXPIRED);
  assert.equal(exp2.syncResult.skippedNetwork, true);
  assert.equal(sent.filter(n => n.id.startsWith("reauth-")).length, 1, "后续轮询不得重复发送过期通知");

  // 4) User updates token -> automatically lifts short-circuit and recovers!
  tokenExpired = false;
  currentCanvasToken = "CANVAS_TOKEN_V2";
  clock.advance(15 * 60 * 1000);
  const recovered = await daemon.triggerSync({ manual: false });
  assert.equal(recovered.syncResult.status, STATUS.OK);

  // 5) Manual refresh racing against an in-progress automatic sync -> serialized, maxConcurrentObserved === 1!
  slowDelayMs = 60;
  clock.advance(60 * 1000);
  const [autoRes, manualRes] = await Promise.all([
    daemon.triggerSync({ manual: false }),
    daemon.triggerSync({ manual: true, forceProbe: false })
  ]);
  assert.equal(maxConcurrentObserved, 1, "手动刷新与自动刷新竞争时严禁并发写入");
  assert.equal(autoRes.syncResult.status, STATUS.OK);
  assert.equal(manualRes.syncResult.status, STATUS.OK);
  slowDelayMs = 0;

  // 6) Simulate 3-hour laptop sleep across 20:00 digest time -> coalesces into 1 wake event & 1 digest!
  const beforeSleepWakeCount = (await daemon.getStatus()).schedule.wakeCount;
  await clock.jumpSleepTo(Campus.stamp("2026-12-29", "21:10"));
  const afterWakeStatus = await daemon.getStatus();
  assert.equal(afterWakeStatus.schedule.wakeCount, beforeSleepWakeCount + 1, "应准确识别休眠唤醒");
  assert.equal(sent.filter(n => n.title.includes("每日简报")).length, 1, "休眠唤醒后当天仅合并补发一份简报，不集中轰炸");
});

test("5. 本机配套服务安全边界与通知脱敏校验：拒绝未授权与跨站请求、拦截示例内容、脱敏分数与 URL 令牌", async t => {
  // Unit checks for notification payload sanitizer
  assert.equal(sanitizeNotificationPayload({ target: "example-hw", title: "示例", text: "示例" }), null, "示例内容永不发送");
  assert.equal(sanitizeNotificationPayload({ sample: true, target: "x", title: "示例", text: "示例" }), null, "sample=true 永不发送");

  const scoreSanitized = sanitizeNotificationPayload({
    id: "grade-1",
    target: "cv-1",
    title: "高等数学成绩公布：得分 96.5 分",
    text: "你的期中成绩: 96.5分，详情 https://oc.sjtu.edu.cn/grades?token=SECRET_123&ticket=TICK_456"
  });
  assert.ok(!scoreSanitized.title.includes("96.5"), "通知标题不得暴露具体分数");
  assert.ok(!scoreSanitized.body.includes("96.5"), "通知正文不得暴露具体分数");
  assert.ok(!scoreSanitized.body.includes("SECRET_123") && !scoreSanitized.body.includes("TICK_456"), "通知不得泄露 URL 令牌");

  // Companion server loopback auth & CSRF protection
  const sb = makeDirSandbox(t, "campus-e-sec-");
  const daemon = createDaemon({
    stateDir: sb.stateDir,
    outputDir: sb.outputDir,
    env: {},
    loadDotEnv: false,
    useRotatedStore: false,
    credentials: { canvasToken: "SUPER_SECRET_CANVAS_TOKEN", aihaokeToken: "SUPER_SECRET_AI_TOKEN" },
    enableServer: true,
    immediateSync: false,
    notifyMode: "mock"
  });

  const started = await daemon.start();
  t.after(() => daemon.stop());
  const baseUrl = `http://127.0.0.1:${started.port}`;

  // 1) Unauthenticated access to /, /api/state, /api/action must be blocked
  const unauthRoot = await fetch(baseUrl + "/");
  assert.equal(unauthRoot.status, 403);
  const unauthState = await fetch(baseUrl + "/api/state");
  assert.equal(unauthState.status, 401);

  // 2) Exchange valid token at /open?token=... for HttpOnly SameSite=Strict cookie
  const openRes = await fetch(started.openUrl, { redirect: "manual" });
  assert.equal(openRes.status, 302);
  const setCookie = openRes.headers.get("set-cookie") || "";
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);
  const sessionCookie = setCookie.split(";")[0];

  // 3) Authorized GET /api/state succeeds and NEVER exposes any secret token
  const authStateRes = await fetch(baseUrl + "/api/state", {
    headers: { Cookie: sessionCookie }
  });
  assert.equal(authStateRes.status, 200);
  const authStateRaw = await authStateRes.text();
  assert.ok(!authStateRaw.includes("SUPER_SECRET_CANVAS_TOKEN"));
  assert.ok(!authStateRaw.includes("SUPER_SECRET_AI_TOKEN"));

  // 4) Cross-origin POST (missing X-Campus-Client or evil Origin) must be rejected with 403 even if cookie were present!
  const csrfAttempt = await fetch(baseUrl + "/api/action", {
    method: "POST",
    headers: {
      Cookie: sessionCookie,
      Origin: "https://evil.example.com",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ action: { type: "mode", demo: false } })
  });
  assert.equal(csrfAttempt.status, 403, "必须拒绝跨源 POST 请求");

  // 5) Browser cookie cannot call /api/admin/stop (CLI Bearer token required)
  const webStopAttempt = await fetch(baseUrl + "/api/admin/stop", {
    method: "POST",
    headers: {
      Cookie: sessionCookie,
      "X-Campus-Client": "companion-web",
      "Content-Type": "application/json"
    },
    body: "{}"
  });
  assert.equal(webStopAttempt.status, 403);
});

test("6. 进程异常退出崩溃自愈与通知显式启停：清理死锁、恢复中断的 sending 提醒、停用通知不打扰且开启后恢复", async t => {
  const sb = makeDirSandbox(t, "campus-e-crash-");
  const day = "2026-12-30";
  const at = hm => Campus.stamp(day, hm);
  const clock = createFakeClock(at("15:00"));
  const sent = [];

  // 1) Simulate a crashed previous daemon: dead PID in daemon.lock.json + interrupted "sending" delivery in personal-state.json
  fs.writeFileSync(
    path.join(sb.stateDir, "daemon.lock.json"),
    JSON.stringify({ pid: 999998, instanceId: "crashed-inst", startedAt: at("14:50"), port: 54321, authToken: "old" }) + "\n",
    "utf8"
  );

  const crashedState = Campus.initial(at("14:55"));
  crashedState.demo = false;
  crashedState.notifications = true;
  crashedState.items = [
    { id: "urgent-after-crash", kind: "task", title: "崩溃前未发完的紧急作业", date: day, time: "17:00", place: "Canvas", text: "", created: at("14:55"), done: false }
  ];
  crashedState.deliveries = {
    "due:urgent-after-crash@2026-12-30|17:00:urgent": {
      key: "due:urgent-after-crash@2026-12-30|17:00:urgent",
      id: "alert-urgent-after-crash",
      target: "urgent-after-crash",
      title: "崩溃前未发完的紧急作业",
      text: "今天 17:00 截止 Canvas",
      status: "sending", // Left mid-flight when previous process crashed!
      createdAt: at("14:58"),
      updatedAt: at("14:58"),
      attempts: 0,
      acceptedAt: null,
      readAt: null,
      lastAttemptAt: at("14:58"),
      lastError: null,
      channel: "windows",
      itemDate: day,
      itemTime: "17:00",
      dueMs: at("17:00"),
      validDate: null
    }
  };
  fs.writeFileSync(path.join(sb.stateDir, "personal-state.json"), JSON.stringify(crashedState, null, 2), "utf8");

  const daemon = createDaemon({
    stateDir: sb.stateDir,
    outputDir: sb.outputDir,
    env: {},
    loadDotEnv: false,
    useRotatedStore: false,
    credentials: { canvasToken: "TOK_C" },
    clock,
    enableServer: false,
    immediateSync: false,
    notifyFn: async payload => {
      sent.push(payload);
      return { ok: true, channel: "mock" };
    }
  });

  const startRes = await daemon.start();
  t.after(() => daemon.stop());

  assert.equal(startRes.ok, true);
  assert.equal(startRes.recoveredFromCrash, true, "应识别并接管异常退出遗留的守护锁");
  assert.equal(sent.length, 1, "崩溃中断在 sending 状态的未过期紧急提醒应在恢复后补投递一次");
  assert.match(sent[0].title, /崩溃前未发完的紧急作业/);

  const recoveredState = await daemon.store.getState();
  assert.equal(
    recoveredState.deliveries["due:urgent-after-crash@2026-12-30|17:00:urgent"].status,
    "accepted",
    "补投递成功后应转为 accepted，后续不再重复"
  );

  // 2) Explicitly disable notifications -> newly discovered urgent task stays in state/timeline without calling OS notifier
  await daemon.store.setNotificationsEnabled(false, clock.now());
  clock.setNow(at("15:10"));
  await daemon.store.applyAction({
    type: "save",
    item: { id: "quiet-task", kind: "task", title: "静音期间新增待办", date: day, time: "17:30", place: "", text: "" },
    weeks: 1,
    edit: false
  }, clock.now());
  await daemon.store.flushNotifications(daemon.notifier, clock.now());
  assert.equal(sent.length, 1, "停用通知期间不应触发系统弹窗");

  // Re-enable notifications -> subsequent new urgent task notifies normally
  await daemon.store.setNotificationsEnabled(true, clock.now());
  clock.setNow(at("15:15"));
  await daemon.store.applyAction({
    type: "save",
    item: { id: "active-task", kind: "task", title: "重新开启通知后的紧急待办", date: day, time: "17:45", place: "", text: "" },
    weeks: 1,
    edit: false
  }, clock.now());
  await daemon.store.flushNotifications(daemon.notifier, clock.now());
  assert.equal(sent.length, 2, "重新启用通知后新紧急事项应正常投递");
  assert.match(sent[1].title, /重新开启通知后的紧急待办/);
});

test("7. CLI 管理命令子进程验证：status / disable-notify / enable-notify / test-notify 正常执行且输出零隐私泄露", async t => {
  const { runDaemonCli } = require("../collector/daemon.cjs");
  const sb = makeDirSandbox(t, "campus-e-cli-");
  const fakeEnv = path.join(sb.root, "fake.env");
  fs.writeFileSync(fakeEnv, "SJTU_CANVAS_TOKEN=CLI_SECRET_TOKEN_999\n", "utf8");

  const logs = [];
  const origLog = console.log;
  t.after(() => { console.log = origLog; });
  console.log = msg => logs.push(String(msg));

  const st1 = await runDaemonCli(["status", "--json", "--state-dir", sb.stateDir, "--output-dir", sb.outputDir, "--dotenv", fakeEnv]);
  assert.equal(st1.exitCode, 0);
  const parsedStatus = JSON.parse(logs.pop());
  assert.equal(parsedStatus.running, false);
  assert.equal(parsedStatus.sync.credentials.canvasConfigured, true);
  assert.ok(!JSON.stringify(parsedStatus).includes("CLI_SECRET_TOKEN_999"), "status JSON 严禁包含令牌明文");

  await runDaemonCli(["disable-notify", "--json", "--state-dir", sb.stateDir, "--dotenv", fakeEnv]);
  assert.equal(JSON.parse(logs.pop()).notificationsEnabled, false);

  await runDaemonCli(["enable-notify", "--json", "--state-dir", sb.stateDir, "--dotenv", fakeEnv]);
  assert.equal(JSON.parse(logs.pop()).notificationsEnabled, true);

  const testNotifyRes = await runDaemonCli(["test-notify", "--notify-mode", "mock", "--json", "--state-dir", sb.stateDir, "--dotenv", fakeEnv]);
  assert.equal(testNotifyRes.exitCode, 0);
  assert.equal(JSON.parse(logs.pop()).ok, true);
});
