"use strict";
// Background auto-sync scheduler, local due-reminder ticker, single-instance lock,
// sleep/wake coalescing, exponential backoff, localhost companion HTTP+SSE server, and CLI controller.
// Strictly pure-HTTP zero-browser collection (D08). Zero external npm dependencies.

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn, execFile } = require("node:child_process");

const {
  STATUS,
  EXIT_CODES,
  SyncError,
  defaultPaths,
  writeJsonAtomic,
  isPidAlive
} = require("./session.cjs");
const { syncOnce, getStatus, openResult } = require("./sync.cjs");
const { createStateStore } = require("./store.cjs");
const { createNotifier, probeNotificationSetting } = require("./notifier.cjs");

const DEFAULT_SYNC_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_TICK_INTERVAL_MS = 60 * 1000;      // 1 minute
const DEFAULT_BASE_BACKOFF_MS = 5 * 60 * 1000;   // 5 minutes
const DEFAULT_MAX_BACKOFF_MS = 60 * 60 * 1000;   // 60 minutes

const DAEMON_LOCK_FILE = "daemon.lock.json";
const DAEMON_STATUS_FILE = "daemon-status.json";
const APP_DIR = path.resolve(__dirname, "..", "app");

const STATIC_ASSETS = Object.freeze({
  "/": { file: "index.html", type: "text/html; charset=utf-8", isHtml: true },
  "/index.html": { file: "index.html", type: "text/html; charset=utf-8", isHtml: true },
  "/screen.css": { file: "screen.css", type: "text/css; charset=utf-8" },
  "/campus.js": { file: "campus.js", type: "text/javascript; charset=utf-8" },
  "/feeds.js": { file: "feeds.js", type: "text/javascript; charset=utf-8" },
  "/timetable.js": { file: "timetable.js", type: "text/javascript; charset=utf-8" },
  "/local.js": { file: "local.js", type: "text/javascript; charset=utf-8" },
  "/page.js": { file: "page.js", type: "text/javascript; charset=utf-8" },
  "/mark.svg": { file: "mark.svg", type: "image/svg+xml" },
  "/icon.png": { file: "icon.png", type: "image/png" }
});

function systemClock() {
  return {
    now: () => Date.now(),
    setTimer: (fn, ms) => setTimeout(fn, Math.max(0, ms)),
    clearTimer: id => clearTimeout(id)
  };
}

function daemonPaths(options = {}) {
  const base = defaultPaths(options);
  const outputDir = path.resolve(options.outputDir || path.join(__dirname, "..", "private"));
  return {
    ...base,
    outputDir,
    daemonLockPath: path.join(base.stateDir, DAEMON_LOCK_FILE),
    daemonStatusPath: path.join(base.stateDir, DAEMON_STATUS_FILE)
  };
}

function readJsonSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function inspectDaemonLock(daemonLockPath) {
  if (!daemonLockPath || !fs.existsSync(daemonLockPath)) {
    return { running: false, stale: false, info: null };
  }
  const info = readJsonSafe(daemonLockPath);
  if (!info || !Number.isInteger(info.pid)) {
    return { running: false, stale: true, info: null };
  }
  if (!isPidAlive(info.pid)) {
    return { running: false, stale: true, info };
  }
  return { running: true, stale: false, info };
}

function timingSafeMatch(expected, actual) {
  if (typeof expected !== "string" || typeof actual !== "string" || !expected) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of String(cookieHeader).split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = v;
  }
  return out;
}

function formatCst(ms) {
  if (!Number.isFinite(ms)) return "无";
  return new Date(ms).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
}

function recoveryHintFor(status) {
  switch (status) {
    case STATUS.AUTH_EXPIRED:
      return "学校访问令牌已过期。请更新本地 .env 中的令牌后执行 `node collector/daemon.cjs refresh`（或点击页面立即刷新）。";
    case STATUS.CONFIG_MISSING:
      return "尚未配置 SJTU_CANVAS_TOKEN。请在本地 .env 写入只读个人访问令牌后执行 `node collector/daemon.cjs refresh`。";
    case STATUS.NETWORK_ERROR:
      return "网络或学校接口暂时不可达，后台已自动启用退避重试，已有待办仍会按时提醒。";
    case STATUS.PARTIAL:
      return "部分来源已更新，个别未更新通道已保留上次可信数据，可在页面「校园消息」核对对应来源时间。";
    case STATUS.LAYOUT_CHANGED:
      return "学校接口返回结构异常，已保护旧快照，后台将继续退避观察。";
    default:
      return null;
  }
}

function localLoopbackOriginOnly(val) {
  return typeof val === "string" && /^http:\/\/127\.0\.0\.1:\d+$/.test(val.trim()) ? val.trim() : undefined;
}

function createDaemon(options = {}) {
  const testCanvasOrigin = options.canvasOrigin || localLoopbackOriginOnly(process.env.CAMPUS_TEST_CANVAS_ORIGIN);
  const testAihaokeOrigin = options.aihaokeOrigin || localLoopbackOriginOnly(process.env.CAMPUS_TEST_AIHAOKE_ORIGIN);
  if (testCanvasOrigin || testAihaokeOrigin) {
    options = {
      ...options,
      ...(testCanvasOrigin ? { canvasOrigin: testCanvasOrigin } : {}),
      ...(testAihaokeOrigin ? { aihaokeOrigin: testAihaokeOrigin } : {}),
      allowHost: options.allowHost || (h => h === "127.0.0.1")
    };
  }
  const paths = daemonPaths(options);
  const clock = options.clock || systemClock();
  const syncIntervalMs = Math.max(200, Number(options.syncIntervalMs ?? DEFAULT_SYNC_INTERVAL_MS));
  const tickIntervalMs = Math.max(100, Number(options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS));
  const baseBackoffMs = Math.max(200, Number(options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS));
  const maxBackoffMs = Math.max(baseBackoffMs, Number(options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS));
  const enableServer = options.enableServer !== false;
  const requestedPort = Number.isInteger(options.port) ? options.port : 0;
  const immediateSync = options.immediateSync !== false;
  const syncFn = options.syncFn || syncOnce;
  const log = typeof options.log === "function" ? options.log : () => {};

  const notifier = options.notifier || createNotifier({
    mode: options.notifyMode,
    notifyFn: options.notifyFn,
    appId: options.appId
  });

  const store = options.store || createStateStore({
    ...options,
    stateDir: paths.stateDir,
    nowFn: () => clock.now(),
    defaultNotifications: options.defaultNotifications !== undefined ? !!options.defaultNotifications : true
  });

  const instanceId = crypto.randomBytes(8).toString("hex");
  const authToken = crypto.randomBytes(24).toString("hex");
  const sessionSecret = crypto.randomBytes(24).toString("hex");

  let running = false;
  let stopping = false;
  let recoveredFromCrash = false;
  let startedAt = null;
  let syncTimer = null;
  let tickTimer = null;
  let nextSyncAt = null;
  let nextTickAt = null;
  let lastTickAt = 0;
  let wakeCount = 0;
  let lastWakeAt = null;

  let consecutiveFailures = 0;
  let lastAttemptAt = null;
  let lastSuccessAt = null;
  let lastSyncStatus = "idle";
  let lastSyncReason = "等待首次同步";
  let staleChannelCount = 0;
  let syncInFlight = null;
  let pendingManualForce = false;

  let server = null;
  let boundPort = null;
  const sseClients = new Set();
  const activeSockets = new Set();

  function buildPublicDaemonStatus(deliverySummary = null, syncStatusSnapshot = null) {
    const syncInfo = syncStatusSnapshot || getStatus({
      ...options,
      stateDir: paths.stateDir,
      outputDir: paths.outputDir
    });
    return {
      running,
      pid: running ? process.pid : null,
      instanceId,
      startedAt,
      recoveredFromCrash,
      companionOrigin: boundPort ? `http://127.0.0.1:${boundPort}` : null,
      intervals: {
        syncIntervalMs,
        tickIntervalMs,
        baseBackoffMs,
        maxBackoffMs
      },
      schedule: {
        lastAttemptAt,
        lastSuccessAt,
        nextSyncAt: running ? nextSyncAt : null,
        nextTickAt: running ? nextTickAt : null,
        consecutiveFailures,
        inBackoff: consecutiveFailures > 0,
        syncInProgress: !!syncInFlight,
        wakeCount,
        lastWakeAt
      },
      sync: {
        status: lastSyncStatus,
        reason: lastSyncReason,
        staleChannelCount,
        recoveryHint: recoveryHintFor(lastSyncStatus),
        sources: syncInfo.sources,
        auth: {
          canvas: {
            status: syncInfo.auth?.canvas?.status || "unknown",
            expiredAt: syncInfo.auth?.canvas?.expiredAt || null
          },
          aihaoke: {
            status: syncInfo.auth?.aihaoke?.status || "unknown",
            expiredAt: syncInfo.auth?.aihaoke?.expiredAt || null,
            lastRenewedAt: syncInfo.auth?.aihaoke?.lastRenewedAt || null
          }
        },
        credentials: syncInfo.credentials
      },
      notifications: {
        channel: notifier.mode,
        summary: deliverySummary
      },
      updatedAt: clock.now()
    };
  }

  async function persistDaemonStatus() {
    try {
      const deliverySummary = await store.getDeliverySummary();
      const snapshot = buildPublicDaemonStatus(deliverySummary);
      writeJsonAtomic(paths.daemonStatusPath, snapshot);
      return snapshot;
    } catch {
      return buildPublicDaemonStatus();
    }
  }

  function broadcastSse(event, data) {
    if (!sseClients.size) return;
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try { res.write(msg); } catch { sseClients.delete(res); }
    }
  }

  async function broadcastFullState() {
    if (!sseClients.size) return;
    const [state, deliverySummary] = await Promise.all([
      store.getState(),
      store.getDeliverySummary()
    ]);
    const daemon = buildPublicDaemonStatus(deliverySummary);
    broadcastSse("state", { state, daemon });
  }

  store.subscribe(() => {
    broadcastFullState().catch(() => {});
  });

  function scheduleNextSync(delayMs) {
    if (!running || stopping) return;
    if (syncTimer !== null) {
      clock.clearTimer(syncTimer);
      syncTimer = null;
    }
    const clamped = Math.max(0, delayMs);
    nextSyncAt = clock.now() + clamped;
    syncTimer = clock.setTimer(() => {
      syncTimer = null;
      triggerSync({ manual: false }).catch(() => {});
    }, clamped);
  }

  function scheduleNextTick(delayMs = tickIntervalMs) {
    if (!running || stopping) return;
    if (tickTimer !== null) {
      clock.clearTimer(tickTimer);
      tickTimer = null;
    }
    const clamped = Math.max(0, delayMs);
    nextTickAt = clock.now() + clamped;
    tickTimer = clock.setTimer(() => {
      tickTimer = null;
      runTick().catch(() => {});
    }, clamped);
  }

  async function executeSingleSyncRound({ forceProbe = false } = {}) {
    const attemptStart = clock.now();
    lastAttemptAt = attemptStart;
    let packsDeliveredInCallback = false;

    const res = await syncFn({
      ...options,
      stateDir: paths.stateDir,
      outputDir: paths.outputDir,
      now: attemptStart,
      forceProbe,
      onPacks: async (effectivePacks) => {
        await store.applyPacks(effectivePacks, clock.now());
        packsDeliveredInCallback = true;
      }
    });

    // Edge-case protection from SYNC-001-D review:
    // Even if onPacks threw or syncOnce reported an error after publishing files, verify disk snapshot!
    if (!packsDeliveredInCallback && (res.built || fs.existsSync(path.join(paths.outputDir, "校园消息.json")))) {
      await store.reconcileFromDiskSnapshot(paths.outputDir, clock.now());
    }

    const finishedAt = clock.now();
    lastSyncStatus = res.status;
    lastSyncReason = res.reason || "";

    if (res.status === STATUS.OK || res.status === STATUS.PARTIAL) {
      consecutiveFailures = 0;
      lastSuccessAt = finishedAt;
      const learnFailures = Number(res.learning?.failureCount || 0);
      const canvasGaps = Number(res.canvas?.coverage?.gapCount || 0);
      staleChannelCount = learnFailures + canvasGaps;
    } else if (res.status === STATUS.AUTH_EXPIRED) {
      consecutiveFailures = 0;
      if (res.shouldNotifyReauth) {
        const platformLabel = res.canvas?.status === STATUS.AUTH_EXPIRED ? "Canvas" : "AI 好课";
        await store.queueSystemAlert(
          {
            id: `reauth-${platformLabel === "Canvas" ? "canvas" : "aihaoke"}-${finishedAt}`,
            dedupeKey: `reauth:${platformLabel}:${res.state?.auth?.canvas?.expiredAt || res.state?.auth?.aihaoke?.expiredAt || finishedAt}`,
            target: "reauth",
            title: `校园时间轴 · ${platformLabel} 授权需更新`,
            text: `${platformLabel} 访问凭证已失效，已有课程与待办已保留。请更新令牌后刷新。`
          },
          finishedAt
        );
      }
    } else if (res.status === STATUS.CONFIG_MISSING || res.status === STATUS.LOCKED) {
      // Do not penalize missing config or external lock contention with exponential network backoff
      if (res.status === STATUS.LOCKED) {
        await store.reconcileFromDiskSnapshot(paths.outputDir, finishedAt);
      }
    } else {
      consecutiveFailures++;
    }

    // Deliver any newly queued urgent tasks, moved notices, digests, or one-shot reauth warnings
    const deliveryOutcome = await store.flushNotifications(notifier, clock.now());

    // Compute next delay
    let nextDelay = syncIntervalMs;
    if (res.status === STATUS.LOCKED) {
      nextDelay = Math.min(30000, syncIntervalMs);
    } else if (consecutiveFailures > 0) {
      nextDelay = Math.min(maxBackoffMs, baseBackoffMs * Math.pow(2, Math.max(0, consecutiveFailures - 1)));
    }
    scheduleNextSync(nextDelay);

    const daemonSnapshot = await persistDaemonStatus();
    broadcastSse("daemon", daemonSnapshot);
    await broadcastFullState();

    return { syncResult: res, deliveryOutcome, daemon: daemonSnapshot };
  }

  async function triggerSync({ manual = false, forceProbe = false } = {}) {
    if (!running && !manual) return null;
    if (syncInFlight) {
      if (manual && forceProbe) {
        pendingManualForce = true;
      }
      const currentOutcome = await syncInFlight;
      if (manual && pendingManualForce && running && !stopping) {
        pendingManualForce = false;
        return triggerSync({ manual: true, forceProbe: true });
      }
      return currentOutcome;
    }

    syncInFlight = (async () => {
      try {
        return await executeSingleSyncRound({ forceProbe: forceProbe || manual });
      } finally {
        syncInFlight = null;
      }
    })();

    return syncInFlight;
  }

  async function runTick() {
    if (!running || stopping) return null;
    const now = clock.now();
    const sleepThreshold = Math.max(tickIntervalMs * 3, 3 * 60 * 1000);
    const wokeFromSleep = lastTickAt > 0 && (now - lastTickAt > sleepThreshold);
    lastTickAt = now;

    if (wokeFromSleep) {
      wakeCount++;
      lastWakeAt = now;
      log("检测到系统休眠唤醒，正在合并错过的检查轮次。");
    }

    // 1. Pick up any external manual refresh snapshot written while running
    if (!syncInFlight) {
      await store.reconcileFromDiskSnapshot(paths.outputDir, now);
    }

    // 2. Run local due-reminder & daily 20:00 digest check (works completely offline!)
    const tickRes = await store.applyAction({ type: "tick" }, now);

    // 3. Flush pending & retryable failed notifications
    const deliveryOutcome = await store.flushNotifications(notifier, clock.now());

    // 4. Schedule next regular 1-minute tick
    scheduleNextTick(tickIntervalMs);

    // 5. If system sleep crossed over scheduled sync time, coalesce missed sync rounds into a single immediate sync
    if (wokeFromSleep && nextSyncAt !== null && clock.now() >= nextSyncAt && !syncInFlight) {
      scheduleNextSync(0);
    }

    const daemonSnapshot = await persistDaemonStatus();
    if (tickRes.changed || deliveryOutcome.attempted > 0 || wokeFromSleep) {
      broadcastSse("daemon", daemonSnapshot);
    }
    return { tickRes, deliveryOutcome, wokeFromSleep, daemon: daemonSnapshot };
  }

  function isRequestAuthorized(req) {
    const authHeader = req.headers.authorization || "";
    if (authHeader.startsWith("Bearer ")) {
      return timingSafeMatch(authToken, authHeader.slice(7).trim());
    }
    const cookies = parseCookies(req.headers.cookie);
    if (cookies.campus_session && timingSafeMatch(sessionSecret, cookies.campus_session)) {
      return true;
    }
    return false;
  }

  function verifySameOriginPost(req) {
    // CLI bearer calls are non-browser authorized clients
    if ((req.headers.authorization || "").startsWith("Bearer ")) return true;
    if (req.headers["x-campus-client"] !== "companion-web") return false;
    const secSite = req.headers["sec-fetch-site"];
    if (secSite && secSite !== "same-origin") return false;
    const origin = req.headers.origin;
    if (origin && boundPort && origin !== `http://127.0.0.1:${boundPort}`) return false;
    return true;
  }

  function startCompanionServer() {
    return new Promise((resolve, reject) => {
      const srv = http.createServer(async (req, res) => {
        try {
          const hostHeader = req.headers.host || `127.0.0.1:${boundPort || 80}`;
          const u = new URL(req.url || "/", `http://${hostHeader}`);

          // Security response headers
          res.setHeader("X-Content-Type-Options", "nosniff");
          res.setHeader("X-Frame-Options", "DENY");
          res.setHeader("Referrer-Policy", "no-referrer");
          res.setHeader("Cache-Control", "no-store");

          // One-step browser bootstrap: exchanges CLI/lock authToken for HttpOnly SameSite=Strict session cookie
          if (req.method === "GET" && u.pathname === "/open") {
            const tok = u.searchParams.get("token") || "";
            if (!timingSafeMatch(authToken, tok)) {
              res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
              return res.end("访问凭证无效或后台已重启，请重新运行打开命令。");
            }
            const hashTarget = u.searchParams.get("hash") ? "#" + encodeURIComponent(u.searchParams.get("hash")) : "";
            res.writeHead(302, {
              "Set-Cookie": `campus_session=${sessionSecret}; HttpOnly; SameSite=Strict; Path=/`,
              Location: "/" + hashTarget
            });
            return res.end();
          }

          // Static assets for companion UI
          if (req.method === "GET" && Object.prototype.hasOwnProperty.call(STATIC_ASSETS, u.pathname)) {
            const spec = STATIC_ASSETS[u.pathname];
            if (spec.isHtml && !isRequestAuthorized(req)) {
              res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
              return res.end("请通过本机命令 `node collector/daemon.cjs open` 或启动脚本打开配套页面。");
            }
            const assetPath = path.join(APP_DIR, spec.file);
            if (!fs.existsSync(assetPath)) {
              res.writeHead(404);
              return res.end();
            }
            if (spec.isHtml) {
              let html = fs.readFileSync(assetPath, "utf8");
              html = html
                .replace("connect-src 'none'", "connect-src 'self'")
                .replace("<title>", '<meta name="campus-companion" content="1">\n  <title>');
              res.setHeader(
                "Content-Security-Policy",
                "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'"
              );
              res.writeHead(200, { "Content-Type": spec.type });
              return res.end(html);
            }
            res.writeHead(200, { "Content-Type": spec.type });
            return res.end(fs.readFileSync(assetPath));
          }

          // All /api/* endpoints strictly require authentication
          if (!u.pathname.startsWith("/api/") || !isRequestAuthorized(req)) {
            res.writeHead(u.pathname.startsWith("/api/") ? 401 : 404, { "Content-Type": "application/json; charset=utf-8" });
            return res.end(JSON.stringify({ error: u.pathname.startsWith("/api/") ? "未授权的本机请求" : "未找到路径" }));
          }

          if (req.method === "GET" && u.pathname === "/api/state") {
            const [state, deliverySummary] = await Promise.all([
              store.getState(),
              store.getDeliverySummary()
            ]);
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
            return res.end(JSON.stringify({ state, daemon: buildPublicDaemonStatus(deliverySummary) }));
          }

          if (req.method === "GET" && u.pathname === "/api/events") {
            res.writeHead(200, {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache, no-transform",
              Connection: "keep-alive"
            });
            sseClients.add(res);
            req.on("close", () => sseClients.delete(res));
            const deliverySummary = await store.getDeliverySummary();
            res.write(`event: daemon\ndata: ${JSON.stringify(buildPublicDaemonStatus(deliverySummary))}\n\n`);
            return;
          }

          if (req.method === "POST") {
            if (!verifySameOriginPost(req)) {
              res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
              return res.end(JSON.stringify({ error: "拒绝跨源请求" }));
            }

            let rawBody = "";
            for await (const chunk of req) {
              rawBody += chunk.toString("utf8");
              if (rawBody.length > 5 * 1024 * 1024) {
                res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
                return res.end(JSON.stringify({ error: "请求体超过限制" }));
              }
            }
            const body = rawBody ? JSON.parse(rawBody) : {};

            if (u.pathname === "/api/admin/stop") {
              if (!(req.headers.authorization || "").startsWith("Bearer ")) {
                res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
                return res.end(JSON.stringify({ error: "仅允许命令行授权令牌停止后台服务" }));
              }
              res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify({ ok: true, stopping: true, pid: process.pid }));
              setImmediate(() => {
                stop().then(() => {
                  if (options.exitOnAdminStop) process.exit(0);
                }).catch(() => {});
              });
              return;
            }

            if (u.pathname === "/api/action") {
              const action = body.action;
              if (!action || typeof action.type !== "string") {
                res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
                return res.end(JSON.stringify({ error: "无效操作" }));
              }

              if (action.type === "daemon-refresh") {
                const outcome = await triggerSync({ manual: true, forceProbe: true });
                const [state, deliverySummary] = await Promise.all([
                  store.getState(),
                  store.getDeliverySummary()
                ]);
                res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
                return res.end(JSON.stringify({
                  state,
                  alerts: [],
                  syncStatus: outcome?.syncResult?.status || lastSyncStatus,
                  syncReason: outcome?.syncResult?.reason || lastSyncReason,
                  daemon: buildPublicDaemonStatus(deliverySummary)
                }));
              }

              if (action.type === "daemon-test-notify") {
                const testOutcome = await notifier.sendTest(clock.now());
                const [state, deliverySummary] = await Promise.all([
                  store.getState(),
                  store.getDeliverySummary()
                ]);
                res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
                return res.end(JSON.stringify({
                  state,
                  alerts: [],
                  testNotification: testOutcome,
                  daemon: buildPublicDaemonStatus(deliverySummary)
                }));
              }

              const applied = await store.applyAction(action, clock.now());
              await store.flushNotifications(notifier, clock.now());
              const [latestState, deliverySummary] = await Promise.all([
                store.getState(),
                store.getDeliverySummary()
              ]);
              await persistDaemonStatus();
              res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
              return res.end(JSON.stringify({
                state: latestState,
                alerts: applied.alerts,
                daemon: buildPublicDaemonStatus(deliverySummary)
              }));
            }
          }

          res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "未找到接口" }));
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: String(err?.message || "处理失败").slice(0, 200) }));
        }
      });

      srv.on("connection", socket => {
        activeSockets.add(socket);
        socket.on("close", () => activeSockets.delete(socket));
      });
      srv.once("error", reject);
      srv.listen(requestedPort, "127.0.0.1", () => {
        srv.off("error", reject);
        server = srv;
        boundPort = srv.address().port;
        resolve(boundPort);
      });
    });
  }

  async function start() {
    if (running) {
      return { ok: true, alreadyRunning: true, status: await persistDaemonStatus() };
    }

    fs.mkdirSync(paths.stateDir, { recursive: true });
    const existing = inspectDaemonLock(paths.daemonLockPath);
    if (existing.running) {
      return {
        ok: false,
        alreadyRunning: true,
        holder: {
          pid: existing.info.pid,
          port: existing.info.port || null,
          startedAt: existing.info.startedAt || null
        }
      };
    }
    if (existing.stale) {
      recoveredFromCrash = true;
      try { fs.rmSync(paths.daemonLockPath, { force: true }); } catch {}
    }

    if (enableServer) {
      await startCompanionServer();
    }

    startedAt = clock.now();
    lastTickAt = startedAt;
    running = true;
    stopping = false;

    writeJsonAtomic(paths.daemonLockPath, {
      pid: process.pid,
      instanceId,
      startedAt,
      host: "127.0.0.1",
      port: boundPort,
      authToken
    });

    // Reconcile any previously published disk snapshot & flush interrupted/pending notifications immediately
    await store.reconcileFromDiskSnapshot(paths.outputDir, clock.now());
    await store.applyAction({ type: "tick" }, clock.now());
    await store.flushNotifications(notifier, clock.now());

    scheduleNextTick(tickIntervalMs);
    if (immediateSync) {
      scheduleNextSync(0);
    } else {
      scheduleNextSync(syncIntervalMs);
    }

    const status = await persistDaemonStatus();
    return {
      ok: true,
      alreadyRunning: false,
      recoveredFromCrash,
      port: boundPort,
      openUrl: boundPort ? `http://127.0.0.1:${boundPort}/open?token=${authToken}` : null,
      status
    };
  }

  async function stop() {
    if (!running && !server) return { ok: true, stopped: true };
    stopping = true;
    running = false;

    if (syncTimer !== null) {
      clock.clearTimer(syncTimer);
      syncTimer = null;
    }
    if (tickTimer !== null) {
      clock.clearTimer(tickTimer);
      tickTimer = null;
    }
    nextSyncAt = null;
    nextTickAt = null;

    if (syncInFlight) {
      try { await syncInFlight; } catch {}
    }

    for (const res of sseClients) {
      try { res.end(); } catch {}
    }
    sseClients.clear();

    if (server) {
      const srv = server;
      server = null;
      boundPort = null;
      for (const sock of activeSockets) {
        try { sock.destroy(); } catch {}
      }
      activeSockets.clear();
      await new Promise(resolve => srv.close(() => resolve()));
    }

    const currentLock = readJsonSafe(paths.daemonLockPath);
    if (currentLock && currentLock.instanceId === instanceId) {
      try { fs.rmSync(paths.daemonLockPath, { force: true }); } catch {}
    }

    const finalStatus = await persistDaemonStatus();
    return { ok: true, stopped: true, status: finalStatus };
  }

  function getOpenUrl(hash = "") {
    if (!boundPort) return null;
    return `http://127.0.0.1:${boundPort}/open?token=${authToken}` + (hash ? `&hash=${encodeURIComponent(hash)}` : "");
  }

  return {
    paths,
    store,
    notifier,
    start,
    stop,
    triggerSync,
    runTick,
    getOpenUrl,
    getAuthToken: () => authToken,
    getStatus: async () => buildPublicDaemonStatus(await store.getDeliverySummary()),
    isRunning: () => running
  };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function callRunningDaemon(lockInfo, pathname, { method = "GET", body = null, timeoutMs = 15000 } = {}) {
  if (!lockInfo?.port || !lockInfo?.authToken) {
    throw new Error("后台实例未开启本机控制端口");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${lockInfo.port}${pathname}`, {
      method,
      headers: {
        Authorization: `Bearer ${lockInfo.authToken}`,
        ...(body ? { "Content-Type": "application/json" } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`);
    return json;
  } finally {
    clearTimeout(timer);
  }
}

async function startDaemonDetached(options = {}) {
  const paths = daemonPaths(options);
  const existing = inspectDaemonLock(paths.daemonLockPath);
  if (existing.running) {
    const status = readJsonSafe(paths.daemonStatusPath);
    return {
      ok: true,
      alreadyRunning: true,
      pid: existing.info.pid,
      port: existing.info.port || null,
      startedAt: existing.info.startedAt || null,
      status
    };
  }

  const args = [__filename, "run", "--state-dir", paths.stateDir, "--output-dir", paths.outputDir];
  if (options.envFile) args.push("--dotenv", options.envFile);
  if (options.syncIntervalMs) args.push("--sync-interval-ms", String(options.syncIntervalMs));
  if (options.tickIntervalMs) args.push("--tick-interval-ms", String(options.tickIntervalMs));
  if (options.notifyMode) args.push("--notify-mode", String(options.notifyMode));
  if (Number.isInteger(options.port)) args.push("--port", String(options.port));

  const child = spawn(process.execPath, args, {
    cwd: path.resolve(__dirname, ".."),
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: options.env ? { ...process.env, ...options.env } : process.env
  });
  child.unref();

  const deadline = Date.now() + (options.startupTimeoutMs || 8000);
  while (Date.now() < deadline) {
    const lock = inspectDaemonLock(paths.daemonLockPath);
    if (lock.running) {
      const status = readJsonSafe(paths.daemonStatusPath);
      return {
        ok: true,
        alreadyRunning: false,
        pid: lock.info.pid,
        port: lock.info.port || null,
        startedAt: lock.info.startedAt || null,
        status
      };
    }
    if (!isPidAlive(child.pid)) break;
    await sleep(100);
  }

  throw new Error("后台进程启动超时，请运行 `node collector/daemon.cjs status` 检查配置与权限。");
}

async function stopDaemonProcess(options = {}) {
  const paths = daemonPaths(options);
  const existing = inspectDaemonLock(paths.daemonLockPath);
  if (!existing.running) {
    if (existing.stale) {
      try { fs.rmSync(paths.daemonLockPath, { force: true }); } catch {}
    }
    const prev = readJsonSafe(paths.daemonStatusPath);
    if (prev && prev.running) {
      writeJsonAtomic(paths.daemonStatusPath, { ...prev, running: false, pid: null, stoppedAt: Date.now() });
    }
    return { ok: true, wasRunning: false, stoppedPid: null };
  }

  const targetPid = existing.info.pid;
  try {
    await callRunningDaemon(existing.info, "/api/admin/stop", { method: "POST", body: {}, timeoutMs: 3000 });
  } catch {
    try { process.kill(targetPid); } catch {}
  }

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && isPidAlive(targetPid)) {
    await sleep(80);
  }
  if (isPidAlive(targetPid)) {
    try { process.kill(targetPid, "SIGKILL"); } catch {}
    const hardDeadline = Date.now() + 2000;
    while (Date.now() < hardDeadline && isPidAlive(targetPid)) {
      await sleep(50);
    }
  }

  try { fs.rmSync(paths.daemonLockPath, { force: true }); } catch {}
  const prev = readJsonSafe(paths.daemonStatusPath);
  if (prev) {
    writeJsonAtomic(paths.daemonStatusPath, {
      ...prev,
      running: false,
      pid: null,
      schedule: { ...(prev.schedule || {}), nextSyncAt: null, nextTickAt: null, syncInProgress: false },
      stoppedAt: Date.now()
    });
  }

  return {
    ok: !isPidAlive(targetPid),
    wasRunning: true,
    stoppedPid: targetPid
  };
}

async function queryDaemonStatus(options = {}) {
  const paths = daemonPaths(options);
  const lock = inspectDaemonLock(paths.daemonLockPath);
  const store = createStateStore({ ...options, stateDir: paths.stateDir });
  const [personalState, deliverySummary, syncInfo] = await Promise.all([
    store.getState(),
    store.getDeliverySummary(),
    Promise.resolve(getStatus({ ...options, stateDir: paths.stateDir, outputDir: paths.outputDir }))
  ]);

  let liveDaemon = null;
  if (lock.running && lock.info?.port && lock.info?.authToken) {
    try {
      const payload = await callRunningDaemon(lock.info, "/api/state", { timeoutMs: 2500 });
      liveDaemon = payload.daemon;
    } catch {}
  }
  const diskDaemon = readJsonSafe(paths.daemonStatusPath);
  const baseDaemon = liveDaemon || diskDaemon;

  return {
    running: lock.running,
    staleLockDetected: lock.stale,
    pid: lock.running ? lock.info.pid : null,
    companionOrigin: lock.running && lock.info?.port ? `http://127.0.0.1:${lock.info.port}` : null,
    startedAt: lock.running ? lock.info.startedAt : (baseDaemon?.startedAt || null),
    recoveredFromCrash: !!baseDaemon?.recoveredFromCrash,
    intervals: baseDaemon?.intervals || {
      syncIntervalMs: DEFAULT_SYNC_INTERVAL_MS,
      tickIntervalMs: DEFAULT_TICK_INTERVAL_MS
    },
    schedule: lock.running
      ? (baseDaemon?.schedule || null)
      : {
          lastAttemptAt: baseDaemon?.schedule?.lastAttemptAt || syncInfo.lastRun?.time || null,
          lastSuccessAt: baseDaemon?.schedule?.lastSuccessAt || syncInfo.sources?.canvas?.lastSuccessAt || null,
          nextSyncAt: null,
          nextTickAt: null,
          consecutiveFailures: baseDaemon?.schedule?.consecutiveFailures || 0,
          inBackoff: false,
          syncInProgress: false
        },
    preferences: {
      notificationsEnabled: !!personalState.notifications,
      digestTime: personalState.digestTime || "20:00",
      reminder: personalState.reminder || "standard"
    },
    notifications: {
      channel: baseDaemon?.notifications?.channel || (process.platform === "win32" ? "windows" : "unsupported"),
      deliveryError: !!personalState.deliveryError,
      summary: deliverySummary
    },
    sync: {
      lastRun: syncInfo.lastRun,
      sources: syncInfo.sources,
      auth: {
        canvas: {
          status: syncInfo.auth?.canvas?.status || "unknown",
          expiredAt: syncInfo.auth?.canvas?.expiredAt || null
        },
        aihaoke: {
          status: syncInfo.auth?.aihaoke?.status || "unknown",
          expiredAt: syncInfo.auth?.aihaoke?.expiredAt || null,
          lastRenewedAt: syncInfo.auth?.aihaoke?.lastRenewedAt || null
        }
      },
      credentials: syncInfo.credentials,
      recoveryHint: recoveryHintFor(syncInfo.lastRun?.status)
    }
  };
}

function openCompanionBrowser(url) {
  if (process.platform === "win32") {
    execFile("cmd.exe", ["/c", "start", "", url], { windowsHide: true });
    return { ok: true, opened: true };
  }
  return { ok: true, opened: false, reason: "请在浏览器中打开配套页面地址。" };
}

function parseDaemonArgs(argv) {
  const flags = new Set();
  const values = {};
  let command = null;

  const commands = new Set([
    "start", "stop", "status", "refresh", "sync", "open",
    "test-notify", "notify-test", "enable-notify", "disable-notify",
    "run", "help"
  ]);

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    const clean = token.replace(/^--/, "");
    if (!command && commands.has(clean)) {
      command = clean;
      continue;
    }
    if (token === "--state-dir" && argv[i + 1]) values.stateDir = argv[++i];
    else if (token === "--output-dir" && argv[i + 1]) values.outputDir = argv[++i];
    else if ((token === "--dotenv" || token === "--env-file") && argv[i + 1]) values.envFile = argv[++i];
    else if (token === "--sync-interval-ms" && argv[i + 1]) values.syncIntervalMs = Number(argv[++i]);
    else if (token === "--sync-interval-min" && argv[i + 1]) values.syncIntervalMs = Number(argv[++i]) * 60000;
    else if (token === "--tick-interval-ms" && argv[i + 1]) values.tickIntervalMs = Number(argv[++i]);
    else if (token === "--notify-mode" && argv[i + 1]) values.notifyMode = argv[++i];
    else if (token === "--port" && argv[i + 1]) values.port = Number(argv[++i]);
    else flags.add(token);
  }

  if (flags.has("--help") || flags.has("-h")) command = "help";
  if (!command) command = "status";
  if (command === "sync") command = "refresh";
  if (command === "notify-test") command = "test-notify";

  return {
    command,
    json: flags.has("--json"),
    noOpen: flags.has("--no-open"),
    open: flags.has("--open"),
    probeNotify: flags.has("--probe-notify"),
    ...values
  };
}

function printDaemonHelp() {
  console.log([
    "校园时间轴 · Windows 本机自动同步与提醒后台助手",
    "",
    "用法：node collector/daemon.cjs <命令> [选项]",
    "",
    "命令：",
    "  start           启动本机后台自动同步与到点提醒（默认每 15 分钟采集、每 1 分钟检查提醒；重复运行不启动多份）",
    "  stop            停止本机后台程序并释放锁（停止后静态网页与浏览器扩展仍可独立查看本地记录）",
    "  status          查看后台运行状态、上次/下次检查时间、来源状态、通知投递统计与恢复指引",
    "  refresh         立即执行一轮同步刷新（与后台自动轮次互斥保护，完成后自动更新打开中的配套页面）",
    "  open            在默认浏览器打开实时自动更新的本机配套时间轴页面",
    "  test-notify     发送一条虚构测试通知，检验本机 Windows 通知中心是否开启并可见",
    "  enable-notify   启用后台 Windows 本机桌面通知",
    "  disable-notify  停用后台 Windows 本机桌面通知（仍继续自动同步和生成页面内简报）",
    "  run             在当前前台进程运行后台循环（供守护进程或调试使用）",
    "",
    "选项：",
    "  --open                   与 start 配合，启动后台后立即打开本机配套页面",
    "  --sync-interval-min <分> 自定义自动采集间隔（分钟，默认 15）",
    "  --tick-interval-ms <毫秒> 自定义本地提醒检查间隔（默认 60000，即 1 分钟）",
    "  --state-dir <目录>       指定状态、个人数据与锁目录（默认 %LOCALAPPDATA%\\CampusTimeline）",
    "  --output-dir <目录>      指定快照导出目录（默认 private/）",
    "  --dotenv <文件>          指定本地私有凭证文件（默认 .env）",
    "  --json                   输出脱敏 JSON 结果"
  ].join("\n"));
}

function printHumanStatus(st) {
  console.log(`后台状态：${st.running ? `运行中 (PID ${st.pid})` : (st.staleLockDetected ? "未运行（检测到上次异常退出，下次启动将自动恢复）" : "未运行")}`);
  if (st.companionOrigin) console.log(`配套页面：${st.companionOrigin}（运行 \`node collector/daemon.cjs open\` 打开自动更新页面）`);
  console.log(`采集间隔：每 ${Math.round((st.intervals?.syncIntervalMs || DEFAULT_SYNC_INTERVAL_MS) / 6000) / 10} 分钟 · 提醒检查：每 ${Math.round((st.intervals?.tickIntervalMs || DEFAULT_TICK_INTERVAL_MS) / 1000)} 秒`);
  console.log(`上次尝试：${formatCst(st.schedule?.lastAttemptAt)} · 上次成功：${formatCst(st.schedule?.lastSuccessAt)}`);
  if (st.running) {
    console.log(`下次采集：${formatCst(st.schedule?.nextSyncAt)}${st.schedule?.inBackoff ? `（失败退避中，连续失败 ${st.schedule.consecutiveFailures} 次）` : ""}`);
    console.log(`下次提醒检查：${formatCst(st.schedule?.nextTickAt)}`);
  }
  console.log(`Canvas 凭证：${st.sync.credentials.canvasConfigured ? `已配置 (${st.sync.credentials.canvasSource})` : "未配置"} · 认证=${st.sync.auth.canvas.status} · 最近成功=${formatCst(st.sync.sources?.canvas?.lastSuccessAt)}`);
  console.log(`AI 好课凭证：${st.sync.credentials.aihaokeConfigured ? "已配置" : "未配置"} · 认证=${st.sync.auth.aihaoke.status} · 最近成功=${formatCst(st.sync.sources?.learning?.lastSuccessAt)}`);
  if (st.sync.lastRun) {
    console.log(`最近同步结果：[${st.sync.lastRun.status}] ${st.sync.lastRun.reason}`);
  }
  const counts = st.notifications.summary?.counts || {};
  console.log(
    `提醒与通知：${st.preferences.notificationsEnabled ? "已启用" : "已停用"} · 简报时间=${st.preferences.digestTime} · 频率=${st.preferences.reminder}` +
    ` · 已受理=${counts.accepted || 0}，待发=${counts.pending || 0}，失败待重试=${counts.failed || 0}，已读/完成=${counts.read || 0}`
  );
  if (st.notifications.summary?.lastError) {
    console.log(`最近通知异常：${st.notifications.summary.lastError}`);
  }
  if (st.sync.recoveryHint) {
    console.log(`恢复指引：${st.sync.recoveryHint}`);
  }
}

async function runDaemonCli(argv = process.argv.slice(2)) {
  const opts = parseDaemonArgs(argv);
  const paths = daemonPaths(opts);

  if (opts.command === "help") {
    printDaemonHelp();
    return { exitCode: 0 };
  }

  if (opts.command === "status") {
    const st = await queryDaemonStatus(opts);
    if (opts.probeNotify) {
      st.notifications.osProbe = await probeNotificationSetting({ mode: opts.notifyMode });
    }
    if (opts.json) console.log(JSON.stringify(st, null, 2));
    else printHumanStatus(st);
    return { exitCode: 0, result: st };
  }

  if (opts.command === "start") {
    const started = await startDaemonDetached(opts);
    if (opts.open && !opts.noOpen) {
      const lock = inspectDaemonLock(paths.daemonLockPath);
      if (lock.running && lock.info?.port && lock.info?.authToken) {
        openCompanionBrowser(`http://127.0.0.1:${lock.info.port}/open?token=${lock.info.authToken}`);
      }
    }
    if (opts.json) {
      console.log(JSON.stringify(started, null, 2));
    } else if (started.alreadyRunning) {
      console.log(`本机后台已在运行中 (PID ${started.pid})，无需重复启动。`);
    } else {
      console.log(`本机后台已启动 (PID ${started.pid})。关闭浏览器后仍会自动同步并通过 Windows 通知提醒。`);
      console.log("运行 `node collector/daemon.cjs open` 可打开自动更新的时间轴页面，`stop` 可随时停止。");
    }
    return { exitCode: 0, result: started };
  }

  if (opts.command === "stop") {
    const stopped = await stopDaemonProcess(opts);
    if (opts.json) {
      console.log(JSON.stringify(stopped, null, 2));
    } else if (!stopped.wasRunning) {
      console.log("本机后台当前未在运行。");
    } else {
      console.log(`已停止本机后台 (原 PID ${stopped.stoppedPid})。静态网页与浏览器扩展的本地查看和导入功能仍可独立使用。`);
    }
    return { exitCode: stopped.ok ? 0 : 1, result: stopped };
  }

  if (opts.command === "open") {
    const lock = inspectDaemonLock(paths.daemonLockPath);
    if (lock.running && lock.info?.port && lock.info?.authToken) {
      const url = `http://127.0.0.1:${lock.info.port}/open?token=${lock.info.authToken}`;
      const opened = opts.noOpen ? { ok: true, opened: false } : openCompanionBrowser(url);
      const out = { ok: true, mode: "companion", companionOrigin: `http://127.0.0.1:${lock.info.port}`, opened: opened.opened };
      if (opts.json) console.log(JSON.stringify(out, null, 2));
      else console.log(`正在打开实时自动更新的配套时间轴页面 (${out.companionOrigin})…`);
      return { exitCode: 0, result: out };
    }
    const fallback = openResult({ outputDir: paths.outputDir });
    if (opts.json) console.log(JSON.stringify({ mode: "static", ok: fallback.ok, opened: fallback.opened, reason: fallback.reason }, null, 2));
    else if (fallback.ok) console.log("后台当前未启动，已打开上次生成的本地静态时间轴网页。");
    else console.error("后台未启动且尚未生成本地快照，请先运行 `node collector/daemon.cjs start --open`。");
    return { exitCode: fallback.ok ? 0 : 1, result: fallback };
  }

  if (opts.command === "refresh") {
    const lock = inspectDaemonLock(paths.daemonLockPath);
    if (lock.running && lock.info?.port && lock.info?.authToken) {
      const res = await callRunningDaemon(lock.info, "/api/action", {
        method: "POST",
        body: { action: { type: "daemon-refresh" } },
        timeoutMs: 120000
      });
      const out = { ok: res.syncStatus === STATUS.OK || res.syncStatus === STATUS.PARTIAL, mode: "daemon", status: res.syncStatus, reason: res.syncReason };
      if (opts.json) console.log(JSON.stringify(out, null, 2));
      else console.log(`已通知运行中的后台完成刷新：[${out.status}] ${out.reason}（打开中的配套页面已自动更新）。`);
      return { exitCode: EXIT_CODES[res.syncStatus] ?? 1, result: out };
    }
    // Fallback when daemon is not running: run one sync round and update persistent personal state
    const store = createStateStore({ ...opts, stateDir: paths.stateDir });
    const notifier = createNotifier({ mode: opts.notifyMode });
    const res = await syncOnce({
      ...opts,
      stateDir: paths.stateDir,
      outputDir: paths.outputDir,
      forceProbe: true,
      onPacks: async packs => {
        await store.applyPacks(packs, Date.now());
      }
    });
    await store.flushNotifications(notifier, Date.now());
    if (opts.json) console.log(JSON.stringify({ ok: res.ok, partial: res.partial, mode: "oneshot", status: res.status, reason: res.reason }, null, 2));
    else console.log(`单轮刷新完成：[${res.status}] ${res.reason}`);
    return { exitCode: EXIT_CODES[res.status] ?? 1, result: res };
  }

  if (opts.command === "enable-notify" || opts.command === "disable-notify") {
    const enabled = opts.command === "enable-notify";
    const lock = inspectDaemonLock(paths.daemonLockPath);
    if (lock.running && lock.info?.port && lock.info?.authToken) {
      const cur = await callRunningDaemon(lock.info, "/api/state");
      await callRunningDaemon(lock.info, "/api/action", {
        method: "POST",
        body: {
          action: {
            type: "prefs",
            time: cur.state?.digestTime || "20:00",
            reminder: cur.state?.reminder || "standard",
            notifications: enabled
          }
        }
      });
    } else {
      const store = createStateStore({ ...opts, stateDir: paths.stateDir });
      await store.setNotificationsEnabled(enabled);
    }
    const out = { ok: true, notificationsEnabled: enabled };
    if (opts.json) console.log(JSON.stringify(out, null, 2));
    else console.log(enabled ? "已启用 Windows 本机桌面通知。" : "已停用 Windows 本机桌面通知。");
    return { exitCode: 0, result: out };
  }

  if (opts.command === "test-notify") {
    const lock = inspectDaemonLock(paths.daemonLockPath);
    let outcome;
    if (lock.running && lock.info?.port && lock.info?.authToken) {
      const res = await callRunningDaemon(lock.info, "/api/action", {
        method: "POST",
        body: { action: { type: "daemon-test-notify" } }
      });
      outcome = res.testNotification;
    } else {
      const notifier = createNotifier({ mode: opts.notifyMode });
      outcome = await notifier.sendTest(Date.now());
    }
    if (opts.json) console.log(JSON.stringify(outcome, null, 2));
    else if (outcome.ok) console.log(`测试通知已提交至系统通知接口 (${outcome.channel})，请查看桌面右下角或 Windows 通知中心。`);
    else console.error(`测试通知未能送达：${outcome.error}`);
    return { exitCode: outcome.ok ? 0 : 1, result: outcome };
  }

  if (opts.command === "run") {
    const daemon = createDaemon({
      ...opts,
      exitOnAdminStop: true,
      log: opts.json ? () => {} : msg => console.log(msg)
    });
    const started = await daemon.start();
    if (!started.ok && started.alreadyRunning) {
      if (opts.json) console.log(JSON.stringify(started, null, 2));
      else console.log(`已有后台实例正在运行 (PID ${started.holder.pid})，当前进程退出。`);
      return { exitCode: 0, result: started };
    }

    const shutdown = () => {
      daemon.stop().finally(() => process.exit(0));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    if (process.platform === "win32") process.once("SIGBREAK", shutdown);

    // Keep foreground daemon process alive until stop() is invoked
    await new Promise(() => {});
  }

  return { exitCode: 1 };
}

if (require.main === module) {
  runDaemonCli(process.argv.slice(2)).then(({ exitCode }) => {
    if (exitCode) process.exitCode = exitCode;
  }).catch(err => {
    console.error(String(err?.message || "后台命令执行失败。"));
    process.exitCode = 1;
  });
}

module.exports = {
  DEFAULT_SYNC_INTERVAL_MS,
  DEFAULT_TICK_INTERVAL_MS,
  DEFAULT_BASE_BACKOFF_MS,
  DEFAULT_MAX_BACKOFF_MS,
  DAEMON_LOCK_FILE,
  DAEMON_STATUS_FILE,
  daemonPaths,
  inspectDaemonLock,
  createDaemon,
  startDaemonDetached,
  stopDaemonProcess,
  queryDaemonStatus,
  parseDaemonArgs,
  runDaemonCli
};
