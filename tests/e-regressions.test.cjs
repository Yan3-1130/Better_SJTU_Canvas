"use strict";
// Regression tests for the 3 pre-E issues identified in tasks/SYNC-001-D-复核.md:
// 1. Slow sync mutex (>15 min with alive holder PID must NOT be stolen; dead PID still reclaims)
// 2. Daily digest at 20:00 coinciding with newly discovered same-day urgent assignment (23:30 due)
// 3. Notification channel transient failure (must separate generation, pending persistence, and acceptance; retry on next tick without duplicating accepted ones)

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const {
  STATUS,
  acquireSyncLock,
  inspectSyncLock
} = require("../collector/session.cjs");
const Campus = require("../app/campus.js");
const Feeds = require("../app/feeds.js");

function createExtensionWorkerEnv({ failFirstCreate = false, nowFn = () => Date.now() } = {}) {
  const storageData = {};
  const createdNotifications = [];
  let createAttempts = 0;

  const chrome = {
    runtime: {
      id: "campus-timeline-test-ext",
      getURL: p => "chrome-extension://campus-timeline-test-ext/" + p
    },
    storage: {
      local: {
        async get(k) {
          return Object.prototype.hasOwnProperty.call(storageData, k)
            ? { [k]: structuredClone(storageData[k]) }
            : {};
        },
        async set(obj) {
          for (const [k, v] of Object.entries(obj)) {
            storageData[k] = structuredClone(v);
          }
        }
      },
      onChanged: { addListener() {} }
    },
    notifications: {
      async create(id, options) {
        createAttempts++;
        if (failFirstCreate && createAttempts === 1) {
          throw new Error("Simulated transient notification channel failure");
        }
        createdNotifications.push({ id, options: structuredClone(options), at: nowFn() });
        return id;
      }
    }
  };

  class CustomDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(nowFn());
      else super(...args);
    }
    static now() {
      return nowFn();
    }
  }

  const sandbox = {
    chrome,
    location: { protocol: "chrome-extension:", hostname: "campus-timeline-test-ext" },
    Date: CustomDate,
    JSON,
    Error,
    Promise,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Math,
    Set,
    Map,
    RegExp,
    URL,
    encodeURIComponent,
    decodeURIComponent,
    isFinite,
    parseInt,
    parseFloat,
    structuredClone,
    setTimeout,
    clearTimeout
  };
  sandbox.globalThis = sandbox;

  const appDir = path.resolve(__dirname, "..", "app");
  for (const scriptName of ["campus.js", "feeds.js", "local.js"]) {
    const src = fs.readFileSync(path.join(appDir, scriptName), "utf8");
    vm.runInNewContext(src, sandbox, { filename: "app/" + scriptName });
  }
  vm.runInNewContext("globalThis.__Local = Local;", sandbox);
  return {
    Local: sandbox.__Local,
    storageData,
    createdNotifications,
    getAttempts: () => createAttempts
  };
}

test("问题1 · 慢同步互斥：持有锁的进程仍存活时，耗时超过 15 分钟也不得被抢占；死进程锁正常回收", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "campus-e-reg1-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, "sync.lock.json");

  const firstLock = await acquireSyncLock(lockPath, { mode: "sync" });
  try {
    // Backdate startedAt by 16 minutes while keeping holder process (process.pid) alive
    const info = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    info.startedAt = Date.now() - 16 * 60 * 1000;
    fs.writeFileSync(lockPath, JSON.stringify(info) + "\n", "utf8");

    const status = inspectSyncLock(lockPath);
    assert.equal(status.locked, true, "存活进程持有的慢同步锁必须保持 locked=true");
    assert.equal(status.stale, false, "存活进程持有的慢同步锁不得标为 stale");

    await assert.rejects(
      () => acquireSyncLock(lockPath, { mode: "manual-refresh" }),
      err => err && err.code === STATUS.LOCKED,
      "第二次申请锁必须被拒绝，防止手动刷新与慢自动轮次同时发布"
    );
  } finally {
    firstLock.release();
  }

  assert.equal(fs.existsSync(lockPath), false, "原持有者释放后锁文件应被清理");

  // Control case: dead process lock older than or within stale window is reclaimed cleanly
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: 999999, token: "dead-holder", mode: "sync", startedAt: Date.now() - 20 * 60 * 1000 }) + "\n",
    "utf8"
  );
  const reclaimed = await acquireSyncLock(lockPath, { mode: "sync" });
  try {
    assert.equal(reclaimed.pid, process.pid);
  } finally {
    reclaimed.release();
  }
});

test("问题2 · 晚间简报与同日紧急作业同时到达：20:00 首次导入当晚 23:30 截止必做项应立即单独提醒，且尊重提醒偏好", () => {
  const day = "2026-12-30";
  const at = time => Campus.stamp(day, time);

  const makePack = (syncTime, endTime = "2026-12-30 23:30:00") => ({
    provider: "learning",
    course: 71,
    name: "高等数学",
    time: syncTime,
    total: 1,
    tasks: [
      {
        taskId: 88,
        taskName: "高数当晚紧急作业",
        requireFlag: 1,
        doneFlag: 0,
        endTime
      }
    ]
  });

  // Control group: 14:00 import of same-day 21:00 assignment alerts immediately
  const ctrl = { ...Campus.initial(at("09:00")), demo: false, reminder: "standard", digestTime: "20:00" };
  const ctrlAlerts = Campus.apply(ctrl, { type: "sources", inputs: [makePack(at("14:00"), "2026-12-30 21:00:00")] }, at("14:00"));
  assert.equal(ctrlAlerts.length, 1);
  assert.equal(ctrlAlerts[0].target, "ai-71-88");

  // Core bug scenario: 20:00 first import of same-day 23:30 mandatory assignment in standard mode
  const s = { ...Campus.initial(at("09:00")), demo: false, reminder: "standard", digestTime: "20:00" };
  const alertsAt20 = Campus.apply(s, { type: "sources", inputs: [makePack(at("20:00"), "2026-12-30 23:30:00")] }, at("20:00"));

  const digestAlerts = alertsAt20.filter(a => a.target === "digest");
  const taskAlerts = alertsAt20.filter(a => a.target === "ai-71-88");
  assert.equal(digestAlerts.length, 1, "20:00 应生成且仅生成一份每日简报");
  assert.equal(taskAlerts.length, 1, "标准模式下 20:00 首次发现当晚 23:30 截止作业必须立即发出单项提醒，不得被简报吞掉");
  assert.match(taskAlerts[0].title, /高数当晚紧急作业/);
  assert.match(taskAlerts[0].text, /23:30/);

  // Digest must not repeat on subsequent ticks
  const tick2005 = Campus.apply(s, { type: "tick" }, at("20:05"));
  assert.equal(tick2005.filter(a => a.target === "digest").length, 0);
  assert.equal(s.reports.length, 1);

  // Respect "final" (only 3 hours before): at 20:00 (3.5h left) only digest, NO premature sent entry; at 20:30 (3.0h left) fires promptly!
  const finalState = { ...Campus.initial(at("09:00")), demo: false, reminder: "final", digestTime: "20:00" };
  const finalAt20 = Campus.apply(finalState, { type: "sources", inputs: [makePack(at("20:00"), "2026-12-30 23:30:00")] }, at("20:00"));
  assert.deepEqual(finalAt20.map(a => a.target), ["digest"]);
  assert.deepEqual(finalState.sent, {}, "未发出的单项提醒绝不能提前写入 sent");
  const finalAt2030 = Campus.apply(finalState, { type: "tick" }, at("20:30"));
  assert.deepEqual(finalAt2030.map(a => a.target), ["ai-71-88"], "仅提前 3 小时模式下应在 20:30 准时提醒");

  // Respect "none" (independent reminders disabled): only digest, no task alerts even at 20:30
  const noneState = { ...Campus.initial(at("09:00")), demo: false, reminder: "none", digestTime: "20:00" };
  const noneAt20 = Campus.apply(noneState, { type: "sources", inputs: [makePack(at("20:00"), "2026-12-30 23:30:00")] }, at("20:00"));
  assert.deepEqual(noneAt20.map(a => a.target), ["digest"]);
  assert.deepEqual(Campus.apply(noneState, { type: "tick" }, at("20:30")), []);
});

test("问题3 · 通知通道暂时失败：区分生成、待发与受理状态，失败后下次 tick 自动重试，已受理不重发，已完成则停发", async () => {
  let currentNow = Campus.stamp("2026-12-30", "15:00");
  const env = createExtensionWorkerEnv({
    failFirstCreate: true,
    nowFn: () => currentNow
  });

  // Enable desktop notifications first
  await env.Local.send({
    type: "prefs",
    time: "20:00",
    reminder: "standard",
    notifications: true
  });

  // Import mandatory assignment due in 30 minutes (15:30)
  const pack = {
    provider: "learning",
    course: 71,
    name: "线性代数",
    time: currentNow,
    total: 1,
    tasks: [
      {
        taskId: 99,
        taskName: "线代随堂小测（虚构通知测试）",
        requireFlag: 1,
        doneFlag: 0,
        endTime: "2026-12-30 15:30:00"
      }
    ]
  };

  const first = await env.Local.send({ type: "sources", inputs: [pack] });
  assert.equal(env.getAttempts(), 1, "首次导入应尝试调用通知接口 1 次");
  assert.equal(env.createdNotifications.length, 0, "首次通知接口抛错，成功受理数为 0");
  assert.equal(first.state.deliveryError, true, "首次失败应标记 deliveryError=true");

  // Verify delivery ledger explicitly distinguishes failed state before acceptance
  const ledgerAfterFail = Object.values(first.state.deliveries || {});
  assert.equal(ledgerAfterFail.length, 1, "应持久化待发/失败的投递记录");
  assert.equal(ledgerAfterFail[0].status, "failed");

  // Next tick (1 minute later, still within validity window before 15:30 due): MUST retry and succeed!
  currentNow = Campus.stamp("2026-12-30", "15:01");
  const second = await env.Local.send({ type: "tick" });
  assert.equal(env.getAttempts(), 2, "下一次 tick 必须重试失败的通知");
  assert.equal(env.createdNotifications.length, 1, "重试后通知接口应成功受理 1 条");
  assert.equal(second.state.deliveryError, false, "重试成功后应清除 deliveryError");
  assert.equal(Object.values(second.state.deliveries)[0].status, "accepted");

  // Third tick (15:02): already accepted -> MUST NOT send duplicate!
  currentNow = Campus.stamp("2026-12-30", "15:02");
  await env.Local.send({ type: "tick" });
  assert.equal(env.getAttempts(), 2, "已受理的通知绝不重复发送");
  assert.equal(env.createdNotifications.length, 1);

  // Control case: if a notification fails, and user marks task completed before next tick, stop retrying!
  let now2 = Campus.stamp("2026-12-30", "16:00");
  const env2 = createExtensionWorkerEnv({ failFirstCreate: true, nowFn: () => now2 });
  await env2.Local.send({ type: "prefs", time: "20:00", reminder: "standard", notifications: true });
  await env2.Local.send({
    type: "sources",
    inputs: [{
      provider: "learning",
      course: 72,
      name: "大学物理",
      time: now2,
      total: 1,
      tasks: [{ taskId: 105, taskName: "大物思考题（虚构）", requireFlag: 1, doneFlag: 0, endTime: "2026-12-30 16:30:00" }]
    }]
  });
  assert.equal(env2.getAttempts(), 1);
  assert.equal(env2.createdNotifications.length, 0);

  // User marks task done at 16:01
  now2 = Campus.stamp("2026-12-30", "16:01");
  const afterToggle = await env2.Local.send({ type: "toggle", id: "ai-72-105" });
  assert.equal(env2.createdNotifications.length, 0, "用户已完成事项，不应再补发失败的旧催促");
  assert.equal(afterToggle.state.deliveryError, false);
  now2 = Campus.stamp("2026-12-30", "16:02");
  await env2.Local.send({ type: "tick" });
  assert.equal(env2.getAttempts(), 1, "已完成事项在后续 tick 中不再重试发送");
});
