"use strict";
// Independent zero-browser pure-HTTP test suite for SYNC-001-C:
// - Pure-HTTP Canvas sync (multi-course union including unfavorited courses, pagination, >10KB while(1); payload)
// - Pure-HTTP all-course AI 好课 auto-discovery via Canvas sessionless_launch -> LTI 1.3 -> lms-chats-server/course_info
// - Pure-HTTP AI 好课 multi-course sync (高等数学 2 pages + 线性代数 14 tasks + 新学期概率统计 + empty + 500 license error isolation)
// - Pure-HTTP AI 好课 rolling renewal (expired token -> loginByTicket -> persists rotated session -> subsequent syncs reuse rotated token cleanly)
// - Auth expiry one-shot notification deduplication, zero-request short-circuit, automatic recovery when token changes
// - Network error, HTTP 503, partial Canvas error, layout/JSON change classification & byte-for-byte snapshot protection
// - Cross-process atomic lock contention & dead-PID stale lock recovery
// - Pluggable credential provider (options > env > .env > rotated store) & onPacks hook for SYNC-001-E
// - Zero browser / zero Playwright / zero personal data / zero writes to private/

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");

const feeds = require("../app/feeds.js");
const {
  STATUS,
  EXIT_CODES,
  acquireSyncLock,
  inspectSyncLock,
  loadSyncState,
  loadRotatedAihaokeSession,
  resolveCredentials
} = require("../collector/session.cjs");
const { discoverAihaokeViaCanvas } = require("../collector/aihaoke-http.cjs");
const { checkAuth, syncOnce, getStatus } = require("../collector/sync.cjs");
const { parseArgs } = require("../collector/refresh.cjs");

const ROOT = path.resolve(__dirname, "..");

function makeSandbox(t, prefix = "ct-http-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const stateDir = path.join(dir, "state");
  const outDir = path.join(dir, "output");
  fs.mkdirSync(outDir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  function writeAtomic(filePath, text) {
    const tmp = filePath + ".tmp";
    fs.writeFileSync(tmp, text, "utf8");
    fs.renameSync(tmp, filePath);
  }
  function savePack(name, pack) {
    feeds.parse(pack);
    writeAtomic(path.join(outDir, name + ".json"), JSON.stringify(pack));
  }
  function build() {
    const files = ["canvas", "learning"]
      .map(n => path.join(outDir, n + ".json"))
      .filter(f => fs.existsSync(f));
    const inputs = files.map(f => JSON.parse(fs.readFileSync(f, "utf8")));
    if (!inputs.length) throw Error("没有可用快照");
    inputs.forEach(feeds.parse);
    const htmlPath = path.join(outDir, "我的校园时间轴.html");
    writeAtomic(htmlPath, "<!doctype html><script id='campusSnapshot'>" + JSON.stringify(inputs) + "</script>");
    writeAtomic(path.join(outDir, "校园消息.json"), JSON.stringify(inputs));
    return htmlPath;
  }
  function snapshotFiles() {
    const map = {};
    for (const f of fs.readdirSync(outDir).sort()) {
      map[f] = fs.readFileSync(path.join(outDir, f), "utf8");
    }
    return map;
  }
  return { dir, stateDir, outDir, savePack, build, snapshotFiles };
}

function makeJwt(payload) {
  const h = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${h}.${p}.sig`;
}

async function startMockCampus(t, state) {
  let canvasOrigin = "";
  let lmsOrigin = "";
  let aiOrigin = "";

  const canvasServer = http.createServer(async (req, res) => {
    const u = new URL(req.url, canvasOrigin);
    if (state.canvasRequests) state.canvasRequests.push(req.method + " " + u.pathname);

    if (state.canvasHttp503) {
      res.writeHead(503, { "Content-Type": "text/plain" });
      return res.end("Service Unavailable");
    }

    // LTI web endpoints (sessionless_launch -> canvas web session -> LTI 1.3 OIDC)
    if (u.pathname.startsWith("/courses/") && u.pathname.includes("/external_tools/9923")) {
      if (u.searchParams.has("session_token")) {
        res.writeHead(302, {
          "Set-Cookie": "canvas_web=ok; Path=/; HttpOnly",
          Location: u.pathname + "?display=borderless"
        });
        return res.end();
      }
      if (!String(req.headers.cookie || "").includes("canvas_web=ok")) {
        res.writeHead(302, { Location: "/login/canvas" });
        return res.end();
      }
      if (u.searchParams.get("launch_type") === "course_home_sub_navigation") {
        const cid = u.pathname.split("/")[2];
        res.writeHead(200, { "Content-Type": "text/html;charset=utf-8" });
        return res.end(
          `<form id="tool_form" target="tool_content" action="${lmsOrigin}/lms-chats-server/canvas-login" method="POST">` +
          `<input type="hidden" name="login_hint" value="${cid}">` +
          `<input type="hidden" name="lti_message_hint" value="hint-${cid}"></form>`
        );
      }
      res.writeHead(200, { "Content-Type": "text/html;charset=utf-8" });
      return res.end("<div>course home</div>");
    }
    if (u.pathname === "/api/lti/authorize") {
      const cid = u.searchParams.get("login_hint");
      res.writeHead(200, { "Content-Type": "text/html;charset=utf-8" });
      return res.end(
        `<form id="authorization_redirect_form" action="${lmsOrigin}/lms-chats-server/redirect" method="POST">` +
        `<input type="hidden" name="id_token" value="idtok-${cid}">` +
        `<input type="hidden" name="state" value="${cid}"></form>`
      );
    }

    // Canvas REST API (Bearer auth)
    const validTokens = state.validCanvasTokens || new Set(["CANVAS_OK"]);
    const auth = req.headers.authorization || "";
    const tok = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!validTokens.has(tok)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ errors: [{ message: "Invalid access token" }] }));
    }

    if (u.pathname === "/api/v1/users/self") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ id: 777, name: "隐私姓名不应泄露" }));
    }
    if (u.pathname === "/api/v1/dashboard/dashboard_cards") {
      if (state.malformedCards) {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ broken: true }));
      }
      const courses = state.courses || [
        { enrollmentType: "StudentEnrollment", shortName: "高等数学I", id: 101 },
        { enrollmentType: "StudentEnrollment", shortName: "线性代数", id: 202 },
        { enrollmentType: "StudentEnrollment", shortName: "体育", id: 303 }
      ];
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end("while(1);" + JSON.stringify(courses));
    }
    if (u.pathname === "/api/v1/courses") {
      const extra = state.extraUnfavoritedCourse
        ? [{ id: 404, name: "概率统计", enrollments: [{ type: "student" }] }]
        : [];
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(extra));
    }
    if (u.pathname.endsWith("/external_tools")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify([{ id: 9923, name: "SJTU AI工具箱", domain: "lms.sjtu.edu.cn" }]));
    }
    if (u.pathname.endsWith("/external_tools/sessionless_launch")) {
      const cid = u.pathname.split("/")[4];
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ id: 9923, url: `${canvasOrigin}/courses/${cid}/external_tools/9923?display=borderless&session_token=STOK` }));
    }
    if (u.pathname === "/api/v1/announcements" && state.partialAnnouncementError) {
      res.writeHead(500, { "Content-Type": "text/plain" });
      return res.end("boom");
    }
    if (u.pathname === "/api/v1/courses/101/assignments") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify([{
        id: 501,
        name: "高数测验" + (state.revision || 1),
        due_at: "2027-01-10T15:59:00Z",
        submission_types: ["online_upload"],
        submission: { workflow_state: "unsubmitted" }
      }]));
    }
    if (u.pathname.startsWith("/api/v1/")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end("[]");
    }
    res.writeHead(404);
    res.end();
  });

  const lmsServer = http.createServer(async (req, res) => {
    const u = new URL(req.url, lmsOrigin);
    let raw = "";
    for await (const ch of req) raw += ch.toString("utf8");
    const params = new URLSearchParams(raw);
    if (u.pathname === "/lms-chats-server/canvas-login") {
      const cid = params.get("login_hint");
      res.writeHead(302, { Location: `${canvasOrigin}/api/lti/authorize?login_hint=${cid}` });
      return res.end();
    }
    if (u.pathname === "/lms-chats-server/redirect") {
      const cid = params.get("state");
      const sisMap = { "101": "SIS-MATH", "202": "SIS-LA", "303": "SIS-PE", "404": "SIS-PROB" };
      const jwt = makeJwt({
        "https://purl.imsglobal.org/spec/lti/claim/custom": {
          course_id: Number(cid),
          course_sis_id: sisMap[cid] || ""
        }
      });
      res.writeHead(302, { Location: `${lmsOrigin}/lms-chats/home?token=${jwt}` });
      return res.end();
    }
    if (u.pathname === "/lms-chats/home") {
      res.writeHead(200, { "Content-Type": "text/html" });
      return res.end("<div id='root'></div>");
    }
    if (u.pathname === "/lms-chats-server/course_info") {
      const sis = u.searchParams.get("courseId");
      const enabled = {
        "SIS-MATH": [{ name: "高等数学", link: "https://sjtu.aihaoke.net/api/auth/unified/toAuth?course=9001&class=9001" }],
        "SIS-LA": [{ name: "线性代数", link: "https://sjtu.aihaoke.net/api/auth/unified/toAuth?course=9002&class=9002" }],
        "SIS-PROB": [{ name: "概率统计", link: "https://sjtu.aihaoke.net/api/auth/unified/toAuth?course=9004&class=9004" }]
      };
      if (enabled[sis]) {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ status: 200, courseInfo: enabled[sis] }));
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ status: 400 }));
    }
    res.writeHead(404);
    res.end();
  });

  const aiServer = http.createServer(async (req, res) => {
    const u = new URL(req.url, aiOrigin);
    if (state.aiRequests) state.aiRequests.push(req.method + " " + u.pathname);
    let raw = "";
    for await (const ch of req) raw += ch.toString("utf8");
    const body = raw ? JSON.parse(raw) : {};
    const reply = (code, data, msg = "操作成功") => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code, msg, data }));
    };

    if (u.pathname === "/api/auth/loginByTicket") {
      const validTickets = state.validAiTickets || new Set(["TICKET_V1"]);
      if (!validTickets.has(body.ticket)) {
        return reply(401, null, "票据已过期");
      }
      const nextToken = "AI_TOKEN_ROTATED_" + (++state.rotateSeq);
      const nextTicket = "TICKET_ROTATED_" + state.rotateSeq;
      state.validAiTokens.add(nextToken);
      validTickets.add(nextTicket);
      return reply(200, { token: nextToken, ticket: nextTicket, roles: ["student"] });
    }

    const auth = req.headers.authorization || "";
    const tok = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!state.validAiTokens.has(tok)) {
      return reply(401, null, "未登录或 token 过期");
    }

    if (u.pathname === "/api/auth/queryCurrentUserInfo") {
      return reply(200, { roles: ["student"], token: tok, ticket: state.currentTicket || "TICKET_V1" });
    }
    if (u.pathname === "/api/auth/getTicket") {
      return reply(200, { data: state.currentTicket || "TICKET_V1" });
    }
    if (u.pathname === "/api/teach/instance/listMyClass") {
      const classes = state.aiClasses || [
        { classId: 9001, instanceId: 1001, instanceName: "高等数学 上", className: "高数1班" },
        { classId: 9002, instanceId: 1002, instanceName: "线性代数", className: "线代2班" }
      ];
      return reply(200, { teachClassResponseList: classes });
    }
    if (u.pathname === "/api/learn/bulletin/queryClassBulletin") {
      return reply(200, { pageNo: 1, pageCount: 0, totalRowCount: 0, rowList: [] });
    }
    if (u.pathname === "/api/learn/task/listTask") {
      const cid = Number(body.classId);
      if (state.aiLicenseExpiredClass === cid) {
        return reply(500, null, "本课程已超出授权运行时长，请联系我们购买运行权益");
      }
      if (cid === 9003) {
        return reply(200, { totalRowCount: 0, pageCount: 0, pageNo: 1, rowList: [] });
      }
      if (cid === 9002) {
        const rowList = Array.from({ length: 14 }, (_, i) => ({
          taskId: 2000 + i + 1,
          taskName: "线代作业" + (i + 1),
          beginTime: "2026-12-01 08:00:00",
          endTime: "2027-01-15 23:59:00",
          lateTime: null,
          requireFlag: 1,
          doneFlag: i < 10 ? 1 : 0,
          taskType: 1
        }));
        return reply(200, { totalRowCount: 14, pageCount: 1, pageNo: 1, rowList });
      }
      const p = Number(body.page?.pageNo || 1);
      if (state.corruptPagination && p === 2) {
        return reply(200, { totalRowCount: 2, pageCount: 2, pageNo: 2, rowList: [{ taskId: 1001, taskName: "重复编号" }] });
      }
      return reply(200, {
        totalRowCount: 2,
        pageCount: 2,
        pageNo: p,
        rowList: [{
          taskId: 1000 + p,
          taskName: "高数样本" + p + "-r" + (state.revision || 1),
          beginTime: "2026-12-01 08:00:00",
          endTime: "2027-01-11 00:00:00",
          lateTime: "2027-01-14 00:00:00",
          requireFlag: p === 1 ? 1 : 0,
          doneFlag: p === 1 ? 1 : 0,
          taskType: 1
        }]
      });
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise(r => canvasServer.listen(0, "127.0.0.1", r));
  await new Promise(r => lmsServer.listen(0, "127.0.0.1", r));
  await new Promise(r => aiServer.listen(0, "127.0.0.1", r));
  t.after(() => { canvasServer.close(); lmsServer.close(); aiServer.close(); });

  canvasOrigin = "http://127.0.0.1:" + canvasServer.address().port;
  lmsOrigin = "http://127.0.0.1:" + lmsServer.address().port;
  aiOrigin = "http://127.0.0.1:" + aiServer.address().port;
  return { canvasOrigin, lmsOrigin, aiOrigin };
}

test("纯 HTTP 零浏览器全量同步：多课程 AI 好课（高数+线代+新课概率统计）自动发现、滚动续期、零隐私泄露", async t => {
  const sb = makeSandbox(t, "ct-http-full-");
  const mockState = {
    validCanvasTokens: new Set(["CANVAS_OK"]),
    validAiTokens: new Set(["AI_TOKEN_V1"]),
    validAiTickets: new Set(["TICKET_V1"]),
    currentTicket: "TICKET_V1",
    rotateSeq: 0,
    extraUnfavoritedCourse: true, // Simulates next semester adding "概率统计"
    aiClasses: [
      { classId: 9001, instanceId: 1001, instanceName: "高等数学 上" },
      { classId: 9002, instanceId: 1002, instanceName: "线性代数" },
      { classId: 9003, instanceId: 1003, instanceName: "空任务课" }
    ]
  };
  const { canvasOrigin, lmsOrigin, aiOrigin } = await startMockCampus(t, mockState);

  const deliveredPacks = [];
  const rotatedEvents = [];

  // 1. Initial sync with valid Canvas token + AI 好课 token (proactively mints rolling ticket into rotated store)
  const r1 = await syncOnce({
    stateDir: sb.stateDir,
    loadDotEnv: false,
    env: {},
    credentials: { canvasToken: "CANVAS_OK", aihaokeToken: "AI_TOKEN_V1" },
    canvasOrigin,
    lmsOrigin,
    aihaokeOrigin: aiOrigin,
    allowHost: h => h === "127.0.0.1",
    discoverAihaoke: true,
    savePack: sb.savePack,
    build: sb.build,
    onCredentialsRotated: ev => rotatedEvents.push(ev),
    onPacks: packs => deliveredPacks.push(...packs.map(p => p.key))
  });

  assert.equal(r1.ok, true);
  assert.equal(r1.transport, "http");
  assert.equal(r1.canvas.courseCount, 4, "Should include 3 dashboard cards + unfavorited 概率统计");
  assert.equal(r1.learning.savedCount, 2, "Should save 高数 + 线代, mark 空任务课 as empty");
  assert.equal(r1.learning.discoveredEnabledCount, 3, "Pure-HTTP LTI discovery found 高数 + 线代 + 概率统计 (skipped 体育)");
  assert.deepEqual(deliveredPacks, ["canvas", "learning-9001", "learning-9002", "learning-9003",
    "learning-bulletin-9001", "learning-bulletin-9002", "learning-bulletin-9003"]);
  assert.equal(fs.existsSync(path.join(sb.outDir, "learning.json")), false, "只读旧版，不再按名称写别名");
  assert.equal(JSON.parse(sb.snapshotFiles()["learning-9003.json"]).confirmedEmpty,true);
  assert.equal(JSON.parse(sb.snapshotFiles()["learning-9001.json"]).canvasCourseId,101);
  assert.ok(fs.existsSync(path.join(sb.outDir, "learning-9001.json")));
  assert.ok(fs.existsSync(path.join(sb.outDir, "learning-9002.json")));
  assert.equal(rotatedEvents.length, 1);
  assert.equal(rotatedEvents[0].ticket, "TICKET_V1");

  // Privacy hygiene: sync-state.json & returned JSON must NEVER contain tokens, tickets, names, or task titles!
  const stateRaw = fs.readFileSync(path.join(sb.stateDir, "sync-state.json"), "utf8");
  const summaryRaw = JSON.stringify(r1);
  for (const secret of ["CANVAS_OK", "AI_TOKEN_V1", "TICKET_V1", "隐私姓名", "高数测验", "线代作业", "高数样本"]) {
    assert.ok(!stateRaw.includes(secret), "sync-state.json leaked: " + secret);
    assert.ok(!summaryRaw.includes(secret), "syncOnce summary leaked: " + secret);
  }

  // 2. Simulate Day 31: initial AI_TOKEN_V1 expires! Same seed credentials in env -> pure-HTTP auto-renews via rotated ticket!
  mockState.validAiTokens.delete("AI_TOKEN_V1");
  mockState.aiRequests = [];
  const r2 = await syncOnce({
    stateDir: sb.stateDir,
    loadDotEnv: false,
    env: {},
    credentials: { canvasToken: "CANVAS_OK", aihaokeToken: "AI_TOKEN_V1" },
    canvasOrigin,
    aihaokeOrigin: aiOrigin,
    savePack: sb.savePack,
    build: sb.build
  });

  assert.equal(r2.ok, true, "Should seamlessly auto-renew AI 好课 token via loginByTicket without browser!");
  assert.equal(r2.learning.renewed, true);
  assert.equal(r2.learning.savedCount, 2);
  assert.ok(mockState.aiRequests.includes("POST /api/auth/loginByTicket"));
  const storedSession = loadRotatedAihaokeSession(path.join(sb.stateDir, "aihaoke-session.json"));
  assert.equal(storedSession.token, "AI_TOKEN_ROTATED_1");
  assert.equal(storedSession.ticket, "TICKET_ROTATED_1");

  // 3. Day 32: Next sync reuses AI_TOKEN_ROTATED_1 directly WITHOUT hitting loginByTicket again!
  mockState.aiRequests = [];
  const r3 = await syncOnce({
    stateDir: sb.stateDir,
    loadDotEnv: false,
    env: {},
    credentials: { canvasToken: "CANVAS_OK", aihaokeToken: "AI_TOKEN_V1" },
    canvasOrigin,
    aihaokeOrigin: aiOrigin,
    savePack: sb.savePack,
    build: sb.build
  });
  assert.equal(r3.ok, true);
  assert.equal(r3.learning.renewed, false, "Should directly use rotated token on subsequent run");
  assert.ok(!mockState.aiRequests.includes("POST /api/auth/loginByTicket"));
});

test("认证过期仅提示一次、短路防重复请求、更换新令牌自动恢复且字节级保护旧快照", async t => {
  const sb = makeSandbox(t, "ct-http-auth-");
  const mockState = {
    validCanvasTokens: new Set(["CANVAS_V1"]),
    validAiTokens: new Set(["AI_V1"]),
    validAiTickets: new Set(["T_V1"]),
    rotateSeq: 0,
    revision: 1,
    canvasRequests: []
  };
  const { canvasOrigin, aiOrigin } = await startMockCampus(t, mockState);
  const common = {
    stateDir: sb.stateDir,
    loadDotEnv: false,
    env: {},
    canvasOrigin,
    aihaokeOrigin: aiOrigin,
    savePack: sb.savePack,
    build: sb.build
  };

  // Seed trusted baseline
  const ok1 = await syncOnce({ ...common, credentials: { canvasToken: "CANVAS_V1", aihaokeToken: "AI_V1" } });
  assert.equal(ok1.ok, true);
  const baselineFiles = sb.snapshotFiles();

  // Revoke Canvas token -> first sync detects AUTH_EXPIRED and notifies ONCE
  mockState.validCanvasTokens.clear();
  mockState.canvasRequests = [];
  const exp1 = await syncOnce({ ...common, credentials: { canvasToken: "CANVAS_V1", aihaokeToken: "AI_V1" } });
  assert.equal(exp1.status, STATUS.AUTH_EXPIRED);
  assert.equal(exp1.needsReauth, true);
  assert.equal(exp1.shouldNotifyReauth, true);
  assert.equal(exp1.skippedNetwork, false);
  assert.deepEqual(sb.snapshotFiles(), baselineFiles);

  // Second background poll with same expired token -> short-circuits with ZERO network requests and NO duplicate alert!
  mockState.canvasRequests = [];
  const exp2 = await syncOnce({ ...common, credentials: { canvasToken: "CANVAS_V1", aihaokeToken: "AI_V1" } });
  assert.equal(exp2.status, STATUS.AUTH_EXPIRED);
  assert.equal(exp2.skippedNetwork, true);
  assert.equal(exp2.shouldNotifyReauth, false);
  assert.equal(mockState.canvasRequests.length, 0);
  assert.deepEqual(sb.snapshotFiles(), baselineFiles);

  // User supplies a brand-new Canvas token -> automatically exits short-circuit WITHOUT needing --force!
  mockState.validCanvasTokens.add("CANVAS_V2");
  mockState.revision = 2;
  const recovered = await syncOnce({ ...common, credentials: { canvasToken: "CANVAS_V2", aihaokeToken: "AI_V1" } });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.skippedNetwork, false);
  assert.equal(recovered.needsReauth, false);
  assert.match(sb.snapshotFiles()["canvas.json"], /高数测验2/);
  assert.equal(loadSyncState(path.join(sb.stateDir, "sync-state.json")).auth.canvas.status, "valid");

  // Also verify checkAuth works cleanly
  const checked = await checkAuth({ ...common, credentials: { canvasToken: "CANVAS_V2", aihaokeToken: "AI_V1" } });
  assert.equal(checked.ok, true);
  assert.equal(checked.canvas.status, STATUS.OK);
  assert.equal(checked.aihaoke.status, STATUS.OK);
});

test("断网、HTTP 503、部分失败、结构变化、AI好课单门授权到期均准确分类且不破坏旧快照", async t => {
  const sb = makeSandbox(t, "ct-http-fail-");
  const mockState = {
    validCanvasTokens: new Set(["CANVAS_OK"]),
    validAiTokens: new Set(["AI_OK"]),
    validAiTickets: new Set(["T_OK"]),
    rotateSeq: 0,
    revision: 1
  };
  const { canvasOrigin, aiOrigin } = await startMockCampus(t, mockState);
  const common = {
    stateDir: sb.stateDir,
    loadDotEnv: false,
    env: {},
    credentials: { canvasToken: "CANVAS_OK", aihaokeToken: "AI_OK" },
    canvasOrigin,
    aihaokeOrigin: aiOrigin,
    savePack: sb.savePack,
    build: sb.build
  };

  // Baseline
  const base = await syncOnce(common);
  assert.equal(base.ok, true);
  const trusted = sb.snapshotFiles();

  // 1. Offline / fetch exception -> NETWORK_ERROR, auth stays valid, files untouched
  const offline = await syncOnce({
    ...common,
    fetch: async () => { throw new TypeError("fetch failed"); }
  });
  assert.equal(offline.status, STATUS.NETWORK_ERROR);
  assert.equal(offline.needsReauth, false);
  assert.equal(offline.state.auth.canvas.status, "valid");
  assert.deepEqual(sb.snapshotFiles(), trusted);

  // 2. HTTP 503 -> NETWORK_ERROR, files untouched
  mockState.canvasHttp503 = true;
  const s503 = await syncOnce(common);
  assert.equal(s503.status, STATUS.NETWORK_ERROR);
  assert.deepEqual(sb.snapshotFiles(), trusted);
  mockState.canvasHttp503 = false;

  // 3. Partial Canvas failure (announcements 500) -> rejected before save, files untouched
  mockState.partialAnnouncementError = true;
  const partialCanvas = await syncOnce(common);
  assert.equal(partialCanvas.status, STATUS.NETWORK_ERROR);
  assert.equal(partialCanvas.canvas.saved, false);
  assert.deepEqual(sb.snapshotFiles(), trusted);
  mockState.partialAnnouncementError = false;

  // 4. Malformed 200 JSON on dashboard_cards -> LAYOUT_CHANGED, auth stays valid, files untouched
  mockState.malformedCards = true;
  const badSchema = await syncOnce(common);
  assert.equal(badSchema.status, STATUS.LAYOUT_CHANGED);
  assert.equal(badSchema.state.auth.canvas.status, "valid");
  assert.deepEqual(sb.snapshotFiles(), trusted);
  mockState.malformedCards = false;

  // 5. Real-world edge case: ONE AI好课 course returns 500 ("本课程已超出授权运行时长"), OTHER course succeeds ->
  // Canvas & healthy course update, failed course retains its previous learning-9001.json untouched!
  mockState.revision = 2;
  mockState.aiLicenseExpiredClass = 9001;
  const partialCourse = await syncOnce(common);
  assert.equal(partialCourse.status, STATUS.PARTIAL);
  assert.equal(partialCourse.canvas.saved, true);
  assert.equal(partialCourse.learning.savedCount, 1);
  assert.match(sb.snapshotFiles()["canvas.json"], /高数测验2/);
  assert.equal(sb.snapshotFiles()["learning-9001.json"], trusted["learning-9001.json"], "Failed course snapshot preserved");
  assert.match(partialCourse.learning.reason, /超出授权运行时长/);
  mockState.aiLicenseExpiredClass = null;

  // 6. Pagination corruption (duplicate taskId) -> LAYOUT_CHANGED on that course, old snapshot preserved
  mockState.corruptPagination = true;
  const badPage = await syncOnce(common);
  assert.equal(badPage.status, STATUS.PARTIAL);
  assert.equal(badPage.learning.courses.find(c => c.aiCourseId === 9001).status, STATUS.LAYOUT_CHANGED);
  assert.equal(sb.snapshotFiles()["learning-9001.json"], trusted["learning-9001.json"]);
  mockState.corruptPagination = false;

  // 7. Dry-run writes zero files
  const beforeDry = sb.snapshotFiles();
  mockState.revision = 9;
  const dry = await syncOnce({ ...common, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.canvas.saved, false);
  assert.equal(dry.built, false);
  assert.deepEqual(sb.snapshotFiles(), beforeDry);
});

test("并发进程互斥锁、死锁回收、凭证优先级(.env/env/options)与缺失配置处理", async t => {
  const sb = makeSandbox(t, "ct-http-lock-");
  const lockPath = path.join(sb.stateDir, "sync.lock.json");

  // Missing token -> CONFIG_MISSING without acquiring lock or touching network
  const missing = await syncOnce({ stateDir: sb.stateDir, loadDotEnv: false, env: {} });
  assert.equal(missing.status, STATUS.CONFIG_MISSING);
  assert.equal(missing.skippedNetwork, true);

  // Credential precedence: options > env > .env (UTF-8 BOM safe!)
  const envFile = path.join(sb.dir, ".env");
  fs.writeFileSync(envFile, "\uFEFFSJTU_CANVAS_TOKEN=FROM_DOTENV\nSJTU_AIHAOKE_TOKEN=\"AI_DOTENV\"\n", "utf8");
  const c1 = resolveCredentials({ stateDir: sb.stateDir, envFile, env: {} });
  assert.equal(c1.canvasToken, "FROM_DOTENV");
  assert.equal(c1.aihaokeToken, "AI_DOTENV");
  assert.equal(c1.sources.canvas, "dotenv");
  const c2 = resolveCredentials({ stateDir: sb.stateDir, envFile, env: { SJTU_CANVAS_TOKEN: "FROM_ENV" } });
  assert.equal(c2.canvasToken, "FROM_ENV");
  assert.equal(c2.sources.canvas, "env");
  const c3 = resolveCredentials({ stateDir: sb.stateDir, envFile, env: { SJTU_CANVAS_TOKEN: "FROM_ENV" }, credentials: { canvasToken: "FROM_OPTS" } });
  assert.equal(c3.canvasToken, "FROM_OPTS");
  assert.equal(c3.sources.canvas, "options");

  // Active lock blocks concurrent syncOnce
  const held = await acquireSyncLock(lockPath, { mode: "sync" });
  try {
    assert.equal(getStatus({ stateDir: sb.stateDir, loadDotEnv: false, env: {} }).lock.locked, true);
    const blocked = await syncOnce({
      stateDir: sb.stateDir,
      loadDotEnv: false,
      env: {},
      credentials: { canvasToken: "SOME_TOKEN" }
    });
    assert.equal(blocked.status, STATUS.LOCKED);
    assert.equal(blocked.detail.holderPid, process.pid);
  } finally {
    held.release();
  }
  assert.equal(inspectSyncLock(lockPath).locked, false);

  // Dead PID stale lock is automatically reclaimed
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, token: "dead", mode: "sync", startedAt: Date.now() - 1000 }));
  const reclaimed = await acquireSyncLock(lockPath, { mode: "sync" });
  try {
    assert.equal(reclaimed.pid, process.pid);
  } finally {
    reclaimed.release();
  }
  assert.equal(fs.existsSync(lockPath), false);
});

test("纯 HTTP 发现器独立验证与 CLI 参数、退出码、--status --json 输出", async t => {
  const sb = makeSandbox(t, "ct-http-cli-");
  const mockState = { validCanvasTokens: new Set(["CANVAS_OK"]), validAiTokens: new Set(), rotateSeq: 0 };
  const { canvasOrigin, lmsOrigin } = await startMockCampus(t, mockState);

  const discovered = await discoverAihaokeViaCanvas({
    canvasToken: "CANVAS_OK",
    courses: [{ id: 101, name: "高等数学I" }, { id: 202, name: "线性代数" }, { id: 303, name: "体育" }],
    canvasOrigin,
    lmsOrigin,
    allowHost: h => h === "127.0.0.1"
  });
  assert.deepEqual(
    discovered.map(d => [d.canvasCourseId, d.hasAihaoke, d.status]),
    [[101, true, "enabled"], [202, true, "enabled"], [303, false, "not_enabled"]]
  );

  // CLI argument parsing & exit codes
  assert.equal(parseArgs(["--check"]).mode, "check");
  assert.equal(parseArgs(["--sync", "--json", "--dry-run", "--discover-ai"]).mode, "sync");
  assert.equal(parseArgs(["--sync", "--discover-ai"]).discoverAihaoke, true);
  assert.equal(parseArgs(["--open"]).mode, "open");
  assert.equal(parseArgs(["--status"]).mode, "status");
  assert.equal(parseArgs([]).mode, "default");
  assert.equal(EXIT_CODES[STATUS.OK], 0);
  assert.equal(EXIT_CODES[STATUS.PARTIAL], 2);
  assert.equal(EXIT_CODES[STATUS.AUTH_EXPIRED], 3);
  assert.equal(EXIT_CODES[STATUS.LOCKED], 4);
  assert.equal(EXIT_CODES[STATUS.NETWORK_ERROR], 5);
  assert.equal(EXIT_CODES[STATUS.LAYOUT_CHANGED], 6);
  assert.equal(EXIT_CODES[STATUS.CONFIG_MISSING], 7);

  // Run CLI --status --json in a real child Node process (zero dependencies, zero NODE_PATH!)
  const cli = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      "collector/refresh.cjs", "--status", "--json", "--state-dir", sb.stateDir, "--dotenv", path.join(sb.dir, "none.env")
    ], { cwd: ROOT, env: { ...process.env, SJTU_CANVAS_TOKEN: "", SJTU_AIHAOKE_TOKEN: "", SJTU_AIHAOKE_TICKET: "" } });
    let stdout = "", stderr = "";
    child.stdout.on("data", d => { stdout += d; });
    child.stderr.on("data", d => { stderr += d; });
    child.on("error", reject);
    child.on("close", code => resolve({ code, stdout, stderr }));
  });
  assert.equal(cli.code, 0, cli.stderr);
  const parsed = JSON.parse(cli.stdout.trim());
  assert.equal(parsed.transport, "http");
  assert.equal(parsed.credentials.canvasConfigured, false);
  assert.equal(parsed.lock.locked, false);
  assert.ok(!cli.stdout.includes("statePath")&&!cli.stdout.includes("lastFailedDigest"),"公开状态不含本机路径或凭证指纹");
});
