"use strict";
// Comprehensive zero-browser, pure-HTTP test suite for SYNC-001-B (AI 好课):
// - Multi-page class listing (standard total/pageCount + fallback short-page + duplicate/missing/runaway guards)
// - All-course Canvas LTI discovery (enabled, confirmed not_enabled, missing SIS ID, HTTP 500/timeout, bad JSON, auth expired)
// - Evidence-based Canvas <-> AI 好课 class matching:
//   * LTI classId match + semester verification
//   * Same-name multi-class (exact classParam vs ambiguous instanceId -> never picks first blindly vs semester disambiguation)
//   * Semester mismatch / explicit classParam mismatch -> downgraded to needs_verification
//   * Shared AI class conflict across two Canvas courses -> ambiguous_mapping
//   * Discovery summary without entries (sync.cjs compatibility) -> needs_verification, still collects all authorized classes
//   * Unmatched AI classes preserved & collected; mapping cache reuse & drift detection on roster changes
// - Single-page & multi-page Learning Tasks (required/optional/unknown, completed/incomplete/unknown, normal due vs late due,
//   no-due tasks, Beijing time normalization, feeds.parse compatibility, duplicate/missing/changed/runaway page guards)
// - Multi-page Bulletins (HTML sanitization, link redaction, missing publish time preserved as null, attachments/images,
//   empty tasks with bulletins independent bulletinPacks, bulletin failure with task success, task failure with bulletin success,
//   duplicate/missing/runaway bulletin pagination guards)
// - Fine-grained error isolation:
//   * Course license runtime expiration (business code 500) != auth_expired != empty != generic network error
//   * Per-course permission denied (403) != account auth_expired
//   * True account auth expiry (session-level & mid-sync circuit breaker)
//   * Integration verification with syncOnce protecting existing learning-<classId>.json byte-for-byte
// - Privacy/redaction & read-only endpoint audit (zero credentials or notice bodies leaked into error summaries)

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");

const feeds = require("../app/feeds.js");
const { STATUS } = require("../collector/session.cjs");
const {
  AIHAOKE_STATUS,
  plainBulletinText,
  normalizeBeijingTime,
  redactSecrets,
  discoverAihaokeViaCanvas,
  listMyAihaokeClasses,
  readAihaokeClassTasks,
  readAihaokeBulletins,
  matchCanvasCoursesToAihaokeClasses,
  collectAllAihaokeHttp
} = require("../collector/aihaoke-http.cjs");
const { syncOnce } = require("../collector/sync.cjs");

const READ_ONLY_AI_ENDPOINTS = new Set([
  "/api/auth/queryCurrentUserInfo",
  "/api/auth/getTicket",
  "/api/auth/loginByTicket",
  "/api/teach/instance/listMyClass",
  "/api/learn/task/queryClassInfo",
  "/api/learn/task/listTask",
  "/api/learn/bulletin/queryClassBulletin"
]);

function makeJwt(payload) {
  const h = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${h}.${p}.sig`;
}

function makeSandbox(t, prefix = "ct-aihaoke-b-") {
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

async function startMockAihaokeServer(t, handler) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    let raw = "";
    for await (const chunk of req) raw += chunk.toString("utf8");
    const body = raw ? JSON.parse(raw) : {};
    calls.push({ method: req.method, path: u.pathname, body, auth: req.headers.authorization || "" });

    const replyJson = (httpStatus, obj) => {
      res.writeHead(httpStatus, { "Content-Type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    const replyOk = data => replyJson(200, { code: 200, msg: "操作成功", data });
    const replyCode = (code, msg, data = null) => replyJson(200, { code, msg, data });

    await handler({ req, res, path: u.pathname, body, replyJson, replyOk, replyCode });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;
  return { origin, calls };
}

async function startMockDiscoveryCluster(t, config) {
  let canvasOrigin = "";
  let lmsOrigin = "";

  const canvasServer = http.createServer((req, res) => {
    const u = new URL(req.url, canvasOrigin);
    if (u.pathname.startsWith("/courses/") && u.pathname.includes("/external_tools/9923")) {
      if (u.searchParams.has("session_token")) {
        res.writeHead(302, {
          "Set-Cookie": "canvas_web=valid_session; Path=/; HttpOnly",
          Location: u.pathname + "?display=borderless"
        });
        return res.end();
      }
      const cid = Number(u.pathname.split("/")[2]);
      if (config.ltiAuthExpiredCourses?.has(cid)) {
        res.writeHead(302, { Location: `${canvasOrigin}/login/canvas` });
        return res.end();
      }
      if (config.ltiHttp500Courses?.has(cid)) {
        res.writeHead(503, { "Content-Type": "text/plain" });
        return res.end("upstream error");
      }
      if (u.searchParams.get("launch_type") === "course_home_sub_navigation") {
        res.writeHead(200, { "Content-Type": "text/html;charset=utf-8" });
        return res.end(
          `<form id="tool_form" target="tool_content" action="${lmsOrigin}/lms-chats-server/canvas-login" method="POST">` +
          `<input type="hidden" name="login_hint" value="${cid}"></form>`
        );
      }
      res.writeHead(200, { "Content-Type": "text/html" });
      return res.end("<div>ok</div>");
    }
    if (u.pathname === "/login/canvas") {
      res.writeHead(200, { "Content-Type": "text/html" });
      return res.end("<form action='/login'>login</form>");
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

    if (req.headers.authorization !== "Bearer " + (config.canvasToken || "CANVAS_TEST")) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ errors: [{ message: "unauthorized" }] }));
    }
    if (u.pathname.endsWith("/external_tools")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify([{ id: 9923, name: "SJTU AI工具箱" }]));
    }
    if (u.pathname.endsWith("/external_tools/sessionless_launch")) {
      const cid = u.pathname.split("/")[4];
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ id: 9923, url: `${canvasOrigin}/courses/${cid}/external_tools/9923?session_token=STOK` }));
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
      const cid = Number(params.get("state"));
      const sisId = config.sisByCourseId?.[cid] ?? "";
      const jwt = makeJwt({
        "https://purl.imsglobal.org/spec/lti/claim/custom": {
          course_id: cid,
          course_sis_id: sisId
        }
      });
      res.writeHead(302, { Location: `${lmsOrigin}/lms-chats/home?token=${jwt}` });
      return res.end();
    }
    if (u.pathname === "/lms-chats/home") {
      res.writeHead(200, { "Content-Type": "text/html" });
      return res.end("<div>home</div>");
    }
    if (u.pathname === "/lms-chats-server/course_info") {
      const sis = u.searchParams.get("courseId");
      const entry = config.courseInfoBySis?.[sis];
      if (typeof entry === "function") return entry(req, res);
      if (entry) {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify(entry));
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ status: 400 }));
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise(resolve => canvasServer.listen(0, "127.0.0.1", resolve));
  await new Promise(resolve => lmsServer.listen(0, "127.0.0.1", resolve));
  t.after(() => { canvasServer.close(); lmsServer.close(); });

  canvasOrigin = "http://127.0.0.1:" + canvasServer.address().port;
  lmsOrigin = "http://127.0.0.1:" + lmsServer.address().port;
  return { canvasOrigin, lmsOrigin };
}

test("1. 多页班级列表分页（标准分页、无总数兜底分页）与缺页/重复页/页码错乱/超限翻页防护", async t => {
  // 1a. Standard paginated class list (3 pages, 5 classes, classPageSize=2)
  const pagesData = {
    1: [
      { classId: 9001, instanceId: 1001, instanceName: "高等数学（上）", className: "高数1班", semesterName: "2026-2027-1" },
      { classId: 9002, instanceId: 1001, instanceName: "高等数学（上）", className: "高数2班", semesterName: "2026-2027-1" }
    ],
    2: [
      { classId: 9003, instanceId: 1002, instanceName: "线性代数", className: "线代1班", semesterName: "2026-2027-1" },
      { classId: 9004, instanceId: 1003, instanceName: "概率统计", className: "概统A班", semesterName: "2026-2027-1" }
    ],
    3: [
      { classId: 9005, instanceId: 1004, instanceName: "大学物理", className: "大物实验班", semesterName: "2026-2027-1" }
    ]
  };
  let mode = "standard";

  const srv = await startMockAihaokeServer(t, ({ path: p, body, replyOk }) => {
    assert.equal(p, "/api/teach/instance/listMyClass");
    const pageNo = Number(body.page?.pageNo || 1);
    if (mode === "standard") {
      return replyOk({
        totalRowCount: 5,
        pageCount: 3,
        pageNo,
        teachClassResponseList: pagesData[pageNo] || []
      });
    }
    if (mode === "no_total_fallback") {
      return replyOk({ teachClassResponseList: pagesData[pageNo] || [] });
    }
    if (mode === "duplicate_page") {
      // Backend ignores pageNo and returns page 1 again
      return replyOk({ teachClassResponseList: pagesData[1] });
    }
    if (mode === "missing_page") {
      return replyOk({
        totalRowCount: 5,
        pageCount: 3,
        pageNo,
        teachClassResponseList: pageNo === 3 ? [] : pagesData[pageNo]
      });
    }
    if (mode === "wrong_page_no") {
      return replyOk({
        totalRowCount: 5,
        pageCount: 3,
        pageNo: 1,
        teachClassResponseList: pagesData[pageNo] || []
      });
    }
    if (mode === "infinite_pages") {
      return replyOk({
        teachClassResponseList: [
          { classId: 8000 + pageNo * 2 - 1, instanceName: "模拟课A" },
          { classId: 8000 + pageNo * 2, instanceName: "模拟课B" }
        ]
      });
    }
  });

  const list1 = await listMyAihaokeClasses("TOK_CLASS", { aihaokeOrigin: srv.origin, classPageSize: 2 });
  assert.equal(list1.length, 5);
  assert.deepEqual(list1.map(c => c.classId), [9001, 9002, 9003, 9004, 9005]);
  assert.equal(list1[0].semester, "2026-2027-1");

  mode = "no_total_fallback";
  const list2 = await listMyAihaokeClasses("TOK_CLASS", { aihaokeOrigin: srv.origin, classPageSize: 2 });
  assert.equal(list2.length, 5);

  mode = "duplicate_page";
  await assert.rejects(
    () => listMyAihaokeClasses("TOK_CLASS", { aihaokeOrigin: srv.origin, classPageSize: 2 }),
    err => err.code === STATUS.LAYOUT_CHANGED && /重复班级编号/.test(err.message)
  );

  mode = "missing_page";
  await assert.rejects(
    () => listMyAihaokeClasses("TOK_CLASS", { aihaokeOrigin: srv.origin, classPageSize: 2 }),
    err => err.code === STATUS.LAYOUT_CHANGED && /缺页/.test(err.message)
  );

  mode = "wrong_page_no";
  await assert.rejects(
    () => listMyAihaokeClasses("TOK_CLASS", { aihaokeOrigin: srv.origin, classPageSize: 2 }),
    err => err.code === STATUS.LAYOUT_CHANGED && /页码错乱/.test(err.message)
  );

  mode = "infinite_pages";
  await assert.rejects(
    () => listMyAihaokeClasses("TOK_CLASS", { aihaokeOrigin: srv.origin, classPageSize: 2, classMaxPages: 3 }),
    err => err.code === STATUS.LAYOUT_CHANGED && /安全上限/.test(err.message)
  );
});

test("2. Canvas LTI 全课程发现：区分已开通、确认未开通、缺 SIS ID、服务 500、坏 JSON 与认证跳登录页", async t => {
  const { canvasOrigin, lmsOrigin } = await startMockDiscoveryCluster(t, {
    canvasToken: "CANVAS_DISC_TOK",
    ltiAuthExpiredCourses: new Set([106]),
    ltiHttp500Courses: new Set([105]),
    sisByCourseId: {
      101: "SIS-MATH-2026",
      102: "SIS-PE-2026",
      103: "SIS-EMPTY-TOOL",
      104: "",
      107: "SIS-LMS-500",
      108: "SIS-LMS-BADJSON"
    },
    courseInfoBySis: {
      "SIS-MATH-2026": {
        status: 200,
        courseInfo: [
          { name: "其他工具", link: "https://other.sjtu.edu.cn/tool" },
          { name: "高等数学", link: "https://sjtu.aihaoke.net/api/auth/unified/toAuth?course=1001&class=9002&token=LEAK_SHOULD_NOT_STORE" }
        ]
      },
      "SIS-PE-2026": { status: 400 },
      "SIS-EMPTY-TOOL": { status: 200, courseInfo: [{ name: "普通工具", link: "https://other.sjtu.edu.cn/x" }] },
      "SIS-LMS-500": (_req, res) => {
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("Bad Gateway");
      },
      "SIS-LMS-BADJSON": (_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{not-valid-json");
      }
    }
  });

  const courses = [
    { id: 101, name: "高等数学（上）", semester: "2026-2027-1" },
    { id: 102, name: "体育（1）", semester: "2026-2027-1" },
    { id: 103, name: "工程导论", semester: "2026-2027-1" },
    { id: 104, name: "缺SIS测试课", semester: "2026-2027-1" },
    { id: 105, name: "LTI服务异常课", semester: "2026-2027-1" },
    { id: 106, name: "LTI会话失效课", semester: "2026-2027-1" },
    { id: 107, name: "工具箱502课", semester: "2026-2027-1" },
    { id: 108, name: "工具箱坏JSON课", semester: "2026-2027-1" }
  ];

  const discovered = await discoverAihaokeViaCanvas({
    canvasToken: "CANVAS_DISC_TOK",
    courses,
    canvasOrigin,
    lmsOrigin,
    allowHost: h => h === "127.0.0.1"
  });

  const byId = new Map(discovered.map(d => [d.canvasCourseId, d]));
  assert.equal(discovered.length, 8, "Every active Canvas course must have a discovery record");
  assert.equal(byId.get(101).status, "enabled");
  assert.equal(byId.get(101).sisCourseId, "SIS-MATH-2026");
  assert.deepEqual(byId.get(101).entries, [{
    name: "高等数学",
    courseParam: "1001",
    classParam: "9002",
    instanceParam: null,
    semester: null
  }]);
  assert.ok(!JSON.stringify(discovered).includes("LEAK_SHOULD_NOT_STORE"), "Must never retain query tokens from discovery links");

  // Confirmed not enabled (both { status: 400 } and non-aihaoke courseInfo)
  assert.equal(byId.get(102).status, AIHAOKE_STATUS.NOT_ENABLED);
  assert.equal(byId.get(103).status, AIHAOKE_STATUS.NOT_ENABLED);

  // Never confuse missing SIS / network error / bad JSON / auth expiry with not_enabled!
  assert.equal(byId.get(104).status, AIHAOKE_STATUS.NO_SIS_ID);
  assert.equal(byId.get(105).status, STATUS.NETWORK_ERROR);
  assert.equal(byId.get(106).status, STATUS.AUTH_EXPIRED);
  assert.equal(byId.get(107).status, STATUS.NETWORK_ERROR);
  assert.equal(byId.get(108).status, STATUS.LAYOUT_CHANGED);
});

test("3. Canvas 与 AI 好课班级映射：同名异班、跨学期核实、冲突拒绝盲选、仅摘要兼容、未执行发现与缓存变化重检", () => {
  const classes = [
    { classId: 9001, instanceId: 1001, name: "高等数学（上）", instanceName: "高等数学（上）", className: "高数1班", semester: "2026-2027-1" },
    { classId: 9002, instanceId: 1001, name: "高等数学（上）", instanceName: "高等数学（上）", className: "高数2班", semester: "2026-2027-1" },
    { classId: 9003, instanceId: 1002, name: "线性代数", instanceName: "线性代数", className: "线代重修旧班", semester: "2025-2026-2" },
    { classId: 9004, instanceId: 1002, name: "线性代数", instanceName: "线性代数", className: "线代当前班", semester: "2026-2027-1" },
    { classId: 9005, instanceId: 1005, name: "概率统计", instanceName: "概率统计", className: "概统A班", semester: "2026-2027-1" },
    { classId: 9006, instanceId: 1006, name: "大学物理", instanceName: "大学物理", className: "大物旧班", semester: "2025-2026-1" },
    { classId: 9007, instanceId: 1007, name: "孤立AI班级", instanceName: "孤立AI班级", className: "独立班", semester: "2026-2027-1" }
  ];

  // 3a. Full discovery covering exact classParam, ambiguous multi-class, semester disambiguation,
  //     semester mismatch, explicit classParam mismatch, not_enabled, discovery_failed, and discovered-not-enrolled
  const canvasCourses = [
    { id: 101, name: "高等数学（上）", semester: "2026-2027-1" }, // exact class=9002
    { id: 102, name: "高等数学（上）平行班", semester: "2026-2027-1" }, // only course=1001 (hits 9001 & 9002 same semester!) -> AMBIGUOUS
    { id: 103, name: "线性代数", semester: "2026-2027-1" }, // only course=1002 -> disambiguated by semester to 9004!
    { id: 104, name: "概率统计", semester: "2026-2027-1" }, // class=9999 (not found) + course=1005 -> explicit mismatch -> NEEDS_VERIFICATION
    { id: 105, name: "大学物理", semester: "2026-2027-1" }, // class=9006 but AI class semester 2025-2026-1 conflicts -> NEEDS_VERIFICATION
    { id: 106, name: "体育", semester: "2026-2027-1" }, // confirmed not_enabled
    { id: 107, name: "工程制图", semester: "2026-2027-1" }, // discovery failed (network_error)
    { id: 108, name: "材料力学", semester: "2026-2027-1" } // enabled class=9988, not in my classes -> unmatched
  ];

  const discovered = [
    { canvasCourseId: 101, hasAihaoke: true, status: "enabled", sisCourseId: "SIS-101", entries: [{ name: "高数", courseParam: "1001", classParam: "9002" }] },
    { canvasCourseId: 102, hasAihaoke: true, status: "enabled", sisCourseId: "SIS-102", entries: [{ name: "高数", courseParam: "1001", classParam: null }] },
    { canvasCourseId: 103, hasAihaoke: true, status: "enabled", sisCourseId: "SIS-103", entries: [{ name: "线代", courseParam: "1002", classParam: null }] },
    { canvasCourseId: 104, hasAihaoke: true, status: "enabled", sisCourseId: "SIS-104", entries: [{ name: "概统", courseParam: "1005", classParam: "9999" }] },
    { canvasCourseId: 105, hasAihaoke: true, status: "enabled", sisCourseId: "SIS-105", entries: [{ name: "大物", courseParam: "1006", classParam: "9006" }] },
    { canvasCourseId: 106, hasAihaoke: false, status: AIHAOKE_STATUS.NOT_ENABLED, sisCourseId: "SIS-106", entries: [] },
    { canvasCourseId: 107, hasAihaoke: false, status: STATUS.NETWORK_ERROR, reason: "LTI 超时", entries: [] },
    { canvasCourseId: 108, hasAihaoke: true, status: "enabled", sisCourseId: "SIS-108", entries: [{ name: "材力", courseParam: "1088", classParam: "9988" }] }
  ];

  const res = matchCanvasCoursesToAihaokeClasses({ canvasCourses, discovered, classes });
  const cov = new Map(res.canvasCoverage.map(c => [c.canvasCourseId, c]));

  assert.equal(res.discoveryMode, "full");
  assert.equal(cov.get(101).mappingStatus, "matched");
  assert.equal(cov.get(101).aiClassId, 9002);
  assert.equal(cov.get(101).matchBasis, "lti_class_id");

  // Same-name multi-class: MUST refuse blind pick!
  assert.equal(cov.get(102).mappingStatus, AIHAOKE_STATUS.AMBIGUOUS_MAPPING);
  assert.equal(cov.get(102).aiClassId, null);
  assert.deepEqual(cov.get(102).candidateClassIds, [9001, 9002]);

  // Cross-semester disambiguation via Canvas semester
  assert.equal(cov.get(103).mappingStatus, "matched");
  assert.equal(cov.get(103).aiClassId, 9004);
  assert.equal(cov.get(103).matchBasis, "lti_instance_id_semester");

  // Explicit classParam mismatch downgraded to needs_verification
  assert.equal(cov.get(104).mappingStatus, AIHAOKE_STATUS.NEEDS_VERIFICATION);
  assert.equal(cov.get(104).aiClassId, null);
  assert.deepEqual(cov.get(104).candidateClassIds, [9005]);

  // Semester conflict downgraded to needs_verification
  assert.equal(cov.get(105).mappingStatus, AIHAOKE_STATUS.NEEDS_VERIFICATION);
  assert.equal(cov.get(105).aiClassId, null);
  assert.deepEqual(cov.get(105).candidateClassIds, [9006]);
  assert.match(cov.get(105).verificationNotes.join(" "), /学期不一致/);

  // Confirmed not_enabled vs discovery_failed vs discovered-not-enrolled
  assert.equal(cov.get(106).mappingStatus, AIHAOKE_STATUS.NOT_ENABLED);
  assert.equal(cov.get(107).mappingStatus, "discovery_failed");
  assert.equal(cov.get(107).discoveryStatus, STATUS.NETWORK_ERROR);
  assert.equal(cov.get(108).mappingStatus, AIHAOKE_STATUS.UNMATCHED);

  // Unmatched AI classes must all be preserved (9001, 9003, 9005, 9006, 9007)
  assert.deepEqual(res.unmatchedClasses.map(u => u.aiCourseId), [9001, 9003, 9005, 9006, 9007]);

  // 3b. Two Canvas courses claiming the SAME AI class -> conflict detection
  const conflictRes = matchCanvasCoursesToAihaokeClasses({
    canvasCourses: [{ id: 201, name: "课A" }, { id: 202, name: "课B" }],
    discovered: [
      { canvasCourseId: 201, hasAihaoke: true, status: "enabled", entries: [{ name: "课A", classParam: "9001" }] },
      { canvasCourseId: 202, hasAihaoke: true, status: "enabled", entries: [{ name: "课B", classParam: "9001" }] }
    ],
    classes: [classes[0]]
  });
  assert.equal(conflictRes.canvasCoverage[0].mappingStatus, AIHAOKE_STATUS.AMBIGUOUS_MAPPING);
  assert.equal(conflictRes.canvasCoverage[1].mappingStatus, AIHAOKE_STATUS.AMBIGUOUS_MAPPING);
  assert.equal(conflictRes.classToCanvas.size, 0);

  // 3c. Summary-only discovery input (current sync.cjs omits entries):
  //     single name hint -> needs_verification, multi-class same name -> ambiguous_mapping
  const summaryOnly = matchCanvasCoursesToAihaokeClasses({
    canvasCourses: [
      { id: 101, name: "高等数学（上）" },
      { id: 104, name: "概率统计" },
      { id: 106, name: "体育" }
    ],
    discoverySummary: [
      { canvasCourseId: 101, hasAihaoke: true, status: "enabled" },
      { canvasCourseId: 104, hasAihaoke: true, status: "enabled" },
      { canvasCourseId: 106, hasAihaoke: false, status: "not_enabled" }
    ],
    classes
  });
  const scov = new Map(summaryOnly.canvasCoverage.map(c => [c.canvasCourseId, c]));
  assert.equal(summaryOnly.discoveryMode, "summary_only");
  assert.equal(summaryOnly.needsRediscovery, true);
  assert.equal(scov.get(101).mappingStatus, AIHAOKE_STATUS.AMBIGUOUS_MAPPING);
  assert.deepEqual(scov.get(101).candidateClassIds, [9001, 9002]);
  assert.equal(scov.get(104).mappingStatus, AIHAOKE_STATUS.NEEDS_VERIFICATION);
  assert.deepEqual(scov.get(104).candidateClassIds, [9005]);
  assert.equal(scov.get(106).mappingStatus, AIHAOKE_STATUS.NOT_ENABLED);
  assert.equal(summaryOnly.classToCanvas.size, 0, "Summary-only without IDs must not auto-bind");

  // 3d. Discovery not run at all
  const noDisc = matchCanvasCoursesToAihaokeClasses({
    canvasCourses: [{ id: 101, name: "高等数学（上）" }],
    classes: [classes[0]]
  });
  assert.equal(noDisc.discoveryMode, "none");
  assert.equal(noDisc.canvasCoverage[0].mappingStatus, AIHAOKE_STATUS.DISCOVERY_NOT_RUN);
  assert.equal(noDisc.unmatchedClasses.length, 1);
  assert.equal(noDisc.unmatchedClasses[0].mappingStatus, AIHAOKE_STATUS.DISCOVERY_NOT_RUN);

  // 3e. Cached mapping reuse when roster unchanged vs drift detection when a course is added or dropped
  const mappingCache = {
    version: 1,
    verifiedAt: Date.now(),
    discovered: [
      { canvasCourseId: 101, hasAihaoke: true, status: "enabled", entries: [{ name: "高数", classParam: "9002" }] },
      { canvasCourseId: 106, hasAihaoke: false, status: AIHAOKE_STATUS.NOT_ENABLED, entries: [] }
    ]
  };
  const cachedStable = matchCanvasCoursesToAihaokeClasses({
    canvasCourses: [{ id: 101, name: "高等数学（上）" }, { id: 106, name: "体育" }],
    mappingCache,
    classes: [classes[1]]
  });
  assert.equal(cachedStable.discoveryMode, "cached");
  assert.equal(cachedStable.needsRediscovery, false);
  assert.equal(cachedStable.canvasCoverage[0].matchBasis, "cached_lti_class_id");

  const cachedDrifted = matchCanvasCoursesToAihaokeClasses({
    canvasCourses: [{ id: 101, name: "高等数学（上）" }, { id: 309, name: "新选课程" }], // 106 dropped, 309 added
    mappingCache,
    classes: [classes[1], classes[4]] // 9005 added
  });
  assert.equal(cachedDrifted.needsRediscovery, true);
  assert.equal(cachedDrifted.canvasCoverage.some(c => c.canvasCourseId === 106), false, "Dropped cached course must not leak back");
  assert.equal(cachedDrifted.canvasCoverage.find(c => c.canvasCourseId === 309).mappingStatus, AIHAOKE_STATUS.DISCOVERY_NOT_RUN);
});

test("4. 单页与多页 Learning Tasks：必做/选读/状态/正常截止与补交分离、北京时间规范化及分页异常拦截", async t => {
  const now = Date.parse("2026-12-30T10:00:00+08:00");
  let mode = "multipage";

  const srv = await startMockAihaokeServer(t, ({ path: p, body, replyOk }) => {
    assert.equal(p, "/api/learn/task/listTask");
    const cid = Number(body.classId);
    const pageNo = Number(body.page?.pageNo || 1);

    if (mode === "singlepage" && cid === 9002) {
      const rowList = Array.from({ length: 14 }, (_, i) => ({
        taskId: 2001 + i,
        taskName: `线代作业 ${i + 1}`,
        beginTime: "2026-12-01 08:00:00",
        endTime: "2026-12-31 23:59:00",
        lateTime: null,
        requireFlag: 1,
        doneFlag: i < 10 ? 1 : 0,
        taskType: 1
      }));
      return replyOk({ totalRowCount: 14, pageCount: 1, pageNo: 1, rowList });
    }

    if (mode === "multipage") {
      // Simulate 2 pages (50 + 23 = 73 tasks): 38 required (36 done, 1 incomplete, 1 unknown), 35 optional (PDFs)
      if (pageNo === 1) {
        const rowList = Array.from({ length: 50 }, (_, i) => {
          if (i === 0) {
            return {
              taskId: 1001,
              taskName: "示例作业（含补交期限）",
              beginTime: "2025-12-24 08:00", // missing seconds -> normalized!
              endTime: "2025-12-31 10:30:00",
              lateTime: "2026-01-04 10:30:00", // lateTime must NOT overwrite endTime!
              requireFlag: "1",
              doneFlag: 0,
              taskType: 1,
              ignoredSecret: "DO_NOT_COPY"
            };
          }
          if (i === 1) {
            return {
              taskId: 1002,
              taskName: "无截止必做思考题",
              beginTime: Date.parse("2026-12-21T00:00:00Z"), // timestamp -> Beijing 08:00:00
              endTime: null,
              lateTime: "",
              requireFlag: 1,
              doneFlag: null, // unknown completion state
              taskType: 2
            };
          }
          const isReq = i < 38;
          return {
            taskId: 1001 + i,
            taskName: isReq ? `必做作业 ${i + 1}` : `选读讲义 ${i + 1}.pdf`,
            beginTime: "2026-12-01 08:00:00",
            endTime: isReq ? "2026-12-29 23:59:00" : null,
            lateTime: null,
            requireFlag: isReq ? 1 : 0,
            doneFlag: isReq ? 1 : 0,
            taskType: isReq ? 1 : 4
          };
        });
        return replyOk({ totalRowCount: 73, pageCount: 2, pageNo: 1, rowList });
      }
      const rowList = Array.from({ length: 23 }, (_, i) => ({
        taskId: 1051 + i,
        taskName: `选读补充材料 ${i + 1}.pdf`,
        beginTime: "2026-12-05 08:00:00",
        endTime: null,
        lateTime: null,
        requireFlag: 0,
        doneFlag: 0,
        taskType: 4
      }));
      return replyOk({ totalRowCount: 73, pageCount: 2, pageNo: 2, rowList });
    }

    if (mode === "duplicate_task_id") {
      return replyOk({
        totalRowCount: 2,
        pageCount: 2,
        pageNo,
        rowList: [{ taskId: 5001, taskName: "重复任务", requireFlag: 1, doneFlag: 0 }]
      });
    }
    if (mode === "missing_page") {
      return replyOk({
        totalRowCount: 3,
        pageCount: 2,
        pageNo,
        rowList: pageNo === 1
          ? [{ taskId: 5001, taskName: "任务1", requireFlag: 1, doneFlag: 0 }, { taskId: 5002, taskName: "任务2", requireFlag: 1, doneFlag: 0 }]
          : []
      });
    }
    if (mode === "total_mutated") {
      return replyOk({
        totalRowCount: pageNo === 1 ? 2 : 3,
        pageCount: 2,
        pageNo,
        rowList: [{ taskId: 5000 + pageNo, taskName: "任务" + pageNo, requireFlag: 1, doneFlag: 0 }]
      });
    }
    if (mode === "runaway_pages") {
      return replyOk({
        totalRowCount: 9999,
        pageCount: 200,
        pageNo: 1,
        rowList: [{ taskId: 5001, taskName: "任务1", requireFlag: 1, doneFlag: 0 }]
      });
    }
    if (mode === "empty_mismatch") {
      return replyOk({
        totalRowCount: 0,
        pageCount: 0,
        pageNo: 1,
        rowList: [{ taskId: 5001, taskName: "幽灵任务", requireFlag: 1, doneFlag: 0 }]
      });
    }
  });

  // Multi-page 73 tasks (高数 profile)
  const mathRes = await readAihaokeClassTasks("TOK_T", { classId: 9001, instanceId: 1001, canvasCourseId: 101, name: "高等数学（上）" }, { aihaokeOrigin: srv.origin, now });
  assert.equal(mathRes.empty, false);
  assert.equal(mathRes.total, 73);
  assert.equal(mathRes.pagination.fetchedPages, 2);
  assert.equal(mathRes.summary.requiredCount, 38);
  assert.equal(mathRes.summary.optionalCount, 35);
  assert.equal(mathRes.summary.requiredIncompleteCount, 1);
  assert.equal(mathRes.summary.unknownCompletionCount, 1);
  assert.equal(mathRes.summary.withLateDueCount, 1);

  const exampleTask = mathRes.pack.tasks[0];
  assert.equal(exampleTask.beginTime, "2025-12-24 08:00:00");
  assert.equal(exampleTask.endTime, "2025-12-31 10:30:00");
  assert.equal(exampleTask.lateTime, "2026-01-04 10:30:00");
  assert.equal(exampleTask.requirement, "required");
  assert.equal(exampleTask.completion, "incomplete");
  assert.equal(exampleTask.lateExtendsDue, true);
  assert.ok(!JSON.stringify(mathRes.pack).includes("DO_NOT_COPY"));

  const noDue = mathRes.pack.tasks[1];
  assert.equal(noDue.beginTime, "2026-12-21 08:00:00");
  assert.equal(noDue.endTime, null);
  assert.equal(noDue.completion, "unknown");

  // Must remain 100% compatible with existing app/feeds.js
  const parsedMath = feeds.parse(mathRes.pack);
  assert.equal(parsedMath.key, "learning-9001");
  assert.equal(parsedMath.rows.length, 73);
  assert.equal(parsedMath.rows[0].date, "2025-12-31");
  assert.equal(parsedMath.rows[0].time, "10:30");
  assert.match(parsedMath.rows[0].text, /补交期限字段 2026-01-04 10:30:00/);
  assert.equal(parsedMath.rows[1].kind, "resource");
  assert.equal(parsedMath.rows[1].status, "完成状态待核实");

  // Single-page 14 tasks (线代 profile)
  mode = "singlepage";
  const laRes = await readAihaokeClassTasks("TOK_T", { classId: 9002, name: "线性代数" }, { aihaokeOrigin: srv.origin, now });
  assert.equal(laRes.total, 14);
  assert.equal(laRes.pagination.fetchedPages, 1);
  assert.equal(feeds.parse(laRes.pack).rows.length, 14);

  // Guard checks
  for (const badMode of ["duplicate_task_id", "missing_page", "total_mutated", "runaway_pages", "empty_mismatch"]) {
    mode = badMode;
    await assert.rejects(
      () => readAihaokeClassTasks("TOK_T", { classId: 9001, name: "高等数学" }, { aihaokeOrigin: srv.origin, now }),
      err => err.code === STATUS.LAYOUT_CHANGED,
      `Task pagination guard should reject mode=${badMode}`
    );
  }
});

test("5. 多页 Bulletins 分页、HTML 清洗脱敏、缺时间不伪造与异常分页防护", async t => {
  const now = Date.parse("2026-12-30T10:00:00+08:00");
  let mode = "multipage";

  const srv = await startMockAihaokeServer(t, ({ path: p, body, replyOk }) => {
    assert.equal(p, "/api/learn/bulletin/queryClassBulletin");
    const pageNo = Number(body.page?.pageNo || 1);
    if (mode === "multipage") {
      const pages = {
        1: [
          {
            bulletinId: 301,
            title: "期末复习与答疑安排",
            content: "<p>请查阅复习提纲<br/>下载链接 https://sjtu.aihaoke.net/file?token=SIGNED_SECRET</p><script>alert(1)</script><img src='a.png'/>",
            publishTime: "2026-12-28 09:30:00",
            updateTime: "2026-12-28 10:00:00",
            creatorName: "示例教师",
            topFlag: 1,
            readFlag: 0,
            attachments: [{ name: "提纲.pdf" }]
          },
          {
            bulletinId: 302,
            title: "作业补交说明",
            content: "<div>正常截止时间不变，补交仅用于特殊情况。</div>",
            publishTime: null, // missing publish time -> must remain null, never replaced by `now`!
            readFlag: 1
          }
        ],
        2: [
          {
            bulletinId: 303,
            title: "考场核对提醒",
            content: "请以教学信息服务网考场为准。",
            createTime: "2026-12-29T04:00:00Z" // UTC -> Beijing 12:00:00
          }
        ]
      };
      return replyOk({ totalRowCount: 3, pageCount: 2, pageNo, rowList: pages[pageNo] || [] });
    }
    if (mode === "confirmed_empty") {
      return replyOk({ totalRowCount: 0, pageCount: 0, pageNo: 1, rowList: [] });
    }
    if (mode === "dup_bulletin") {
      return replyOk({
        totalRowCount: 2,
        pageCount: 2,
        pageNo,
        rowList: [{ bulletinId: 301, title: "重复公告", content: "正文" }]
      });
    }
    if (mode === "missing_bulletin_page") {
      return replyOk({
        totalRowCount: 3,
        pageCount: 2,
        pageNo,
        rowList: pageNo === 1
          ? [{ bulletinId: 301, title: "A", content: "A" }]
          : [{ bulletinId: 302, title: "B", content: "B" }]
      });
    }
    if (mode === "bad_schema") {
      return replyOk({ unexpected: true });
    }
  });

  const res = await readAihaokeBulletins(
    "TOK_B",
    { classId: 9001, instanceId: 1001, canvasCourseId: 101, name: "高等数学（上）", className: "高数1班", semester: "2026-2027-1" },
    { aihaokeOrigin: srv.origin, bulletinPageSize: 2, now }
  );
  assert.equal(res.empty, false);
  assert.equal(res.total, 3);
  assert.equal(res.pagination.fetchedPages, 2);
  assert.equal(res.bulletins.length, 3);

  const b1 = res.bulletins[0];
  assert.equal(b1.bulletinId, 301);
  assert.equal(b1.publishedAt, "2026-12-28 09:30:00");
  assert.equal(b1.pinned, true);
  assert.equal(b1.read, false);
  assert.equal(b1.attachments, 1);
  assert.equal(b1.images, 1);
  assert.match(b1.text, /请查阅复习提纲/);
  assert.match(b1.text, /\[链接见原文\]/);
  assert.ok(!b1.text.includes("SIGNED_SECRET"));
  assert.ok(!b1.text.includes("alert(1)"));
  assert.equal(b1.source, "高等数学（上） · AI 好课公告");

  const b2 = res.bulletins[1];
  assert.equal(b2.publishedAt, null, "Missing publish time must not be fabricated with scrape time");
  assert.equal(b2.date, null);
  assert.equal(b2.read, true);

  const b3 = res.bulletins[2];
  assert.equal(b3.publishedAt, "2026-12-29 12:00:00", "UTC timestamp must normalize to Beijing time");
  assert.equal(res.pack.provider, "learning-bulletin");
  assert.equal(res.pack.time, now);

  mode = "confirmed_empty";
  const emptyRes = await readAihaokeBulletins("TOK_B", { classId: 9001, name: "高等数学（上）" }, { aihaokeOrigin: srv.origin, now });
  assert.equal(emptyRes.empty, true);
  assert.equal(emptyRes.total, 0);
  assert.deepEqual(emptyRes.bulletins, []);

  for (const badMode of ["dup_bulletin", "missing_bulletin_page", "bad_schema"]) {
    mode = badMode;
    await assert.rejects(
      () => readAihaokeBulletins("TOK_B", { classId: 9001, name: "高等数学（上）" }, { aihaokeOrigin: srv.origin, now }),
      err => err.code === STATUS.LAYOUT_CHANGED,
      `Bulletin guard should reject mode=${badMode}`
    );
  }
});

test("6. 逐课隔离全场景：空任务有公告、公告失败但任务成功、单课授权时长到期(500)、单课权限受限(403)与正常课并存，且全只读无泄密", async t => {
  const SECRET_TOKEN = "AI_SECRET_TOKEN_XYZ987";
  const SECRET_TICKET = "AI_SECRET_TICKET_ABC654";
  const SENSITIVE_BODY = "机密公告正文绝对不得进入错误摘要";

  const srv = await startMockAihaokeServer(t, ({ path: p, body, replyOk, replyCode, replyJson }) => {
    if (p === "/api/auth/queryCurrentUserInfo") {
      return replyOk({ roles: ["student"], token: SECRET_TOKEN, ticket: SECRET_TICKET });
    }
    if (p === "/api/auth/getTicket") {
      return replyOk({ data: SECRET_TICKET });
    }
    if (p === "/api/teach/instance/listMyClass") {
      return replyOk({
        totalRowCount: 5,
        pageCount: 1,
        pageNo: 1,
        teachClassResponseList: [
          { classId: 9001, instanceId: 1001, instanceName: "高等数学（上）", className: "高数1班", semesterName: "2026-2027-1" },
          { classId: 9002, instanceId: 1002, instanceName: "线性代数", className: "线代2班", semesterName: "2026-2027-1" },
          { classId: 9003, instanceId: 1003, instanceName: "概率统计", className: "概统1班", semesterName: "2026-2027-1" },
          { classId: 9004, instanceId: 1004, instanceName: "大学物理", className: "大物1班", semesterName: "2026-2027-1" },
          { classId: 9005, instanceId: 1005, instanceName: "离散数学", className: "离散1班", semesterName: "2026-2027-1" }
        ]
      });
    }
    if (p === "/api/learn/task/listTask") {
      const cid = Number(body.classId);
      // 9001: Real-world course runtime license expiration (code 500) + accidentally echoes token
      if (cid === 9001) {
        return replyCode(500, `本课程已超出授权运行时长，请联系我们购买运行权益 (Bearer ${SECRET_TOKEN})`);
      }
      // 9002: Healthy tasks (1 page, 2 tasks) -> bulletin will fail!
      if (cid === 9002) {
        return replyOk({
          totalRowCount: 2,
          pageCount: 1,
          pageNo: 1,
          rowList: [
            { taskId: 201, taskName: "线代习题1", beginTime: "2026-12-10 08:00:00", endTime: "2027-01-05 23:59:00", requireFlag: 1, doneFlag: 0 },
            { taskId: 202, taskName: "线代讲义.pdf", beginTime: "2026-12-10 08:00:00", endTime: null, requireFlag: 0, doneFlag: 0 }
          ]
        });
      }
      // 9003: Confirmed EMPTY tasks, but HAS bulletins!
      if (cid === 9003) {
        return replyOk({ totalRowCount: 0, pageCount: 0, pageNo: 1, rowList: [] });
      }
      // 9004: Per-course permission denied (HTTP 403)
      if (cid === 9004) {
        return replyJson(403, { code: 403, msg: "您暂无权限访问该班级" });
      }
      // 9005: Both tasks and bulletins succeed
      if (cid === 9005) {
        return replyOk({
          totalRowCount: 1,
          pageCount: 1,
          pageNo: 1,
          rowList: [{ taskId: 501, taskName: "图论作业", beginTime: "2026-12-15 08:00:00", endTime: "2027-01-08 23:59:00", requireFlag: 1, doneFlag: 1 }]
        });
      }
    }
    if (p === "/api/learn/bulletin/queryClassBulletin") {
      const cid = Number(body.classId);
      // 9001: Task license expired, but bulletin succeeds -> proves task failure preserves bulletin result!
      if (cid === 9001) {
        return replyOk({
          totalRowCount: 1,
          pageCount: 1,
          pageNo: 1,
          rowList: [{ bulletinId: 9101, title: "高数期末通知", content: SENSITIVE_BODY, publishTime: "2026-12-27 12:00:00" }]
        });
      }
      // 9002: Bulletin server error 503 while tasks succeeded!
      if (cid === 9002) {
        return replyJson(503, { error: "bulletin service unavailable" });
      }
      // 9003: Empty tasks, 2 bulletins!
      if (cid === 9003) {
        return replyOk({
          totalRowCount: 2,
          pageCount: 1,
          pageNo: 1,
          rowList: [
            { bulletinId: 9301, title: "概统开课通知", content: "欢迎选修概率统计。", publishTime: "2026-12-20 09:00:00" },
            { bulletinId: 9302, title: "教材版本说明", content: "请使用第四版教材。", publishTime: "2026-12-21 09:00:00" }
          ]
        });
      }
      // 9004: Business code 403 permission denied
      if (cid === 9004) {
        return replyCode(403, `无权查看该班公告 token=${SECRET_TICKET}`);
      }
      // 9005: Confirmed empty bulletins
      if (cid === 9005) {
        return replyOk({ totalRowCount: 0, pageCount: 0, pageNo: 1, rowList: [] });
      }
    }
    replyJson(404, { code: 404, msg: "not found" });
  });

  const canvasCourses = [
    { id: 101, name: "高等数学（上）", semester: "2026-2027-1" },
    { id: 102, name: "线性代数", semester: "2026-2027-1" },
    { id: 103, name: "概率统计", semester: "2026-2027-1" },
    { id: 104, name: "大学物理", semester: "2026-2027-1" },
    { id: 105, name: "离散数学", semester: "2026-2027-1" },
    { id: 106, name: "体育", semester: "2026-2027-1" }
  ];
  const discovered = [
    { canvasCourseId: 101, hasAihaoke: true, status: "enabled", sisCourseId: "SIS-101", entries: [{ name: "高数", classParam: "9001" }] },
    { canvasCourseId: 102, hasAihaoke: true, status: "enabled", sisCourseId: "SIS-102", entries: [{ name: "线代", classParam: "9002" }] },
    { canvasCourseId: 103, hasAihaoke: true, status: "enabled", sisCourseId: "SIS-103", entries: [{ name: "概统", classParam: "9003" }] },
    { canvasCourseId: 104, hasAihaoke: true, status: "enabled", sisCourseId: "SIS-104", entries: [{ name: "大物", classParam: "9004" }] },
    { canvasCourseId: 105, hasAihaoke: true, status: "enabled", sisCourseId: "SIS-105", entries: [{ name: "离散", classParam: "9005" }] },
    { canvasCourseId: 106, hasAihaoke: false, status: AIHAOKE_STATUS.NOT_ENABLED, sisCourseId: "SIS-106", entries: [] }
  ];

  const collected = await collectAllAihaokeHttp({
    token: SECRET_TOKEN,
    ticket: SECRET_TICKET,
    aihaokeOrigin: srv.origin,
    canvasCourses,
    discovered
  });

  // Strict read-only endpoint audit
  for (const call of srv.calls) {
    assert.ok(READ_ONLY_AI_ENDPOINTS.has(call.path), "Unexpected non-read-only AI 好课 endpoint called: " + call.path);
  }

  const byAi = new Map(collected.courses.map(c => [c.aiCourseId, c]));
  const byCanvas = new Map(collected.coverage.map(c => [c.canvasCourseId, c]));

  // 9001: Course license expired on tasks, bulletin succeeded!
  assert.equal(byAi.get(9001).taskStatus, AIHAOKE_STATUS.COURSE_LICENSE_EXPIRED);
  assert.equal(byAi.get(9001).status, AIHAOKE_STATUS.COURSE_LICENSE_EXPIRED);
  assert.equal(byAi.get(9001).keepPreviousTasks, true);
  assert.equal(byAi.get(9001).bulletinStatus, STATUS.OK);
  assert.equal(byAi.get(9001).keepPreviousBulletins, false);
  assert.equal(byAi.get(9001).coverageStatus, STATUS.PARTIAL);
  assert.equal(collected.packs.some(p => p.aiCourseId === 9001), false, "Failed task course must NOT emit empty pack");
  assert.equal(collected.bulletinPacks.some(p => p.aiCourseId === 9001), true, "Bulletin result preserved despite task failure");

  // 9002: Task succeeded, bulletin failed (HTTP 503) -> task pack preserved, old bulletin protected!
  assert.equal(byAi.get(9002).taskStatus, STATUS.OK);
  assert.equal(byAi.get(9002).bulletinStatus, STATUS.NETWORK_ERROR);
  assert.equal(byAi.get(9002).coverageStatus, STATUS.PARTIAL);
  assert.equal(byAi.get(9002).keepPreviousTasks, false);
  assert.equal(byAi.get(9002).keepPreviousBulletins, true);
  assert.equal(collected.packs.some(p => p.key === "learning-9002"), true);
  assert.equal(collected.bulletinPacks.some(p => p.aiCourseId === 9002), false);

  // 9003: Confirmed EMPTY tasks + 2 bulletins -> NOT in packs (feeds.parse rejects empty), YES in bulletinPacks!
  assert.equal(byAi.get(9003).taskStatus, AIHAOKE_STATUS.EMPTY);
  assert.equal(byAi.get(9003).bulletinStatus, STATUS.OK);
  assert.equal(byAi.get(9003).coverageStatus, STATUS.OK);
  assert.equal(byAi.get(9003).keepPreviousTasks, false);
  assert.equal(collected.packs.some(p => p.aiCourseId === 9003), false);
  const bPack9003 = collected.bulletinPacks.find(p => p.key === "learning-bulletin-9003");
  assert.ok(bPack9003, "Empty-task course with bulletins must deliver independent bulletinPack for D");
  assert.equal(bPack9003.total, 2);
  assert.equal(bPack9003.canvasCourseId, 103);

  // 9004: Per-course permission denied (NOT account auth_expired!)
  assert.equal(byAi.get(9004).taskStatus, AIHAOKE_STATUS.PERMISSION_DENIED);
  assert.equal(byAi.get(9004).bulletinStatus, AIHAOKE_STATUS.PERMISSION_DENIED);
  assert.equal(byAi.get(9004).keepPreviousTasks, true);
  assert.equal(byAi.get(9004).keepPreviousBulletins, true);

  // 9005: Task ok + confirmed empty bulletins
  assert.equal(byAi.get(9005).taskStatus, STATUS.OK);
  assert.equal(byAi.get(9005).bulletinStatus, AIHAOKE_STATUS.EMPTY);
  assert.equal(byAi.get(9005).coverageStatus, STATUS.OK);
  assert.equal(collected.packs.some(p => p.key === "learning-9005"), true);

  // 106 (Canvas): Confirmed not_enabled
  assert.equal(byCanvas.get(106).discoveryStatus, AIHAOKE_STATUS.NOT_ENABLED);
  assert.equal(byCanvas.get(106).keepPreviousTasks, false);

  // Summary counts & zero false auth_expired!
  assert.equal(collected.summary.authExpiredCount, 0);
  assert.equal(collected.summary.taskLicenseExpiredCount, 1);
  assert.equal(collected.summary.taskPermissionDeniedCount, 1);
  assert.equal(collected.summary.taskOkCount, 2);
  assert.equal(collected.summary.taskEmptyCount, 1);
  assert.equal(collected.summary.bulletinOkCount, 2);
  assert.equal(collected.summary.bulletinEmptyCount, 1);
  assert.equal(collected.summary.bulletinFailedCount, 2);

  // Privacy hygiene: NO secret tokens, tickets, or sensitive notice body in courses / coverage / unmatched / mappingSnapshot!
  const sanitizedSurface = JSON.stringify({
    courses: collected.courses,
    coverage: collected.coverage,
    unmatchedClasses: collected.unmatchedClasses,
    mappingSnapshot: collected.mappingSnapshot,
    summary: collected.summary
  });
  for (const leaked of [SECRET_TOKEN, SECRET_TICKET, SENSITIVE_BODY]) {
    assert.ok(!sanitizedSurface.includes(leaked), "Sanitized status surface must NEVER leak: " + leaked);
  }

  // Every emitted task pack passes existing feeds.parse!
  for (const item of collected.packs) {
    assert.doesNotThrow(() => feeds.parse(item.pack));
  }
});

test("7. 真正账号认证失效（同步前失效 & 同步中途 401 熔断）与 syncOnce 联合验证单课授权到期不触发重登且保护旧快照", async t => {
  // 7a. Mid-sync true 401 triggers circuit breaker so remaining classes do NOT spam 401 requests
  const midSrv = await startMockAihaokeServer(t, ({ path: p, body, replyOk, replyCode }) => {
    if (p === "/api/auth/queryCurrentUserInfo") return replyOk({ roles: ["student"], token: "TOK_MID", ticket: "T_MID" });
    if (p === "/api/auth/getTicket") return replyOk({ data: "T_MID" });
    if (p === "/api/teach/instance/listMyClass") {
      return replyOk({
        teachClassResponseList: [
          { classId: 9101, instanceName: "课程一" },
          { classId: 9102, instanceName: "课程二" },
          { classId: 9103, instanceName: "课程三" }
        ]
      });
    }
    if (p === "/api/learn/task/listTask") {
      if (body.classId === 9101) return replyCode(401, "登录已失效，请重新登录");
      throw new Error("Should have circuit-broken after 401 on 9101!");
    }
    return replyOk({ totalRowCount: 0, pageCount: 0, pageNo: 1, rowList: [] });
  });

  const midRes = await collectAllAihaokeHttp({ token: "TOK_MID", ticket: "T_MID", aihaokeOrigin: midSrv.origin });
  assert.equal(midRes.summary.authExpiredCount, 3);
  assert.equal(midRes.courses.every(c => c.status === STATUS.AUTH_EXPIRED && c.keepPreviousTasks), true);
  assert.equal(midSrv.calls.filter(c => c.path === "/api/learn/task/listTask").length, 1, "Must short-circuit remaining classes on true 401");

  // 7b. Account-level expired token without valid ticket throws AUTH_EXPIRED immediately
  const expiredSrv = await startMockAihaokeServer(t, ({ replyCode }) => replyCode(401, "token 已过期"));
  await assert.rejects(
    () => collectAllAihaokeHttp({ token: "DEAD_TOK", aihaokeOrigin: expiredSrv.origin }),
    err => err.code === STATUS.AUTH_EXPIRED
  );

  // 7c. Verify syncOnce integration: course_license_expired preserves previous learning-9001.json byte-for-byte
  //     and keeps state.auth.aihaoke.status === "valid" (NO false reauth alert!)
  const sb = makeSandbox(t, "ct-b-synconce-");
  let licenseExpired = false;
  const aiSrv = await startMockAihaokeServer(t, ({ path: p, body, replyOk, replyCode }) => {
    if (p === "/api/auth/queryCurrentUserInfo") return replyOk({ roles: ["student"], token: "AI_TOK", ticket: "AI_TKT" });
    if (p === "/api/auth/getTicket") return replyOk({ data: "AI_TKT" });
    if (p === "/api/teach/instance/listMyClass") {
      return replyOk({
        teachClassResponseList: [
          { classId: 9001, instanceId: 1001, instanceName: "高等数学 上" },
          { classId: 9002, instanceId: 1002, instanceName: "线性代数" }
        ]
      });
    }
    if (p === "/api/learn/task/listTask") {
      if (body.classId === 9001 && licenseExpired) {
        return replyCode(500, "本课程已超出授权运行时长，请联系我们购买运行权益");
      }
      return replyOk({
        totalRowCount: 1,
        pageCount: 1,
        pageNo: 1,
        rowList: [{
          taskId: body.classId === 9001 ? 101 : 201,
          taskName: body.classId === 9001 ? "高数基线作业" : "线代作业",
          beginTime: "2026-12-01 08:00:00",
          endTime: "2027-01-10 23:59:00",
          requireFlag: 1,
          doneFlag: 0
        }]
      });
    }
    if (p === "/api/learn/bulletin/queryClassBulletin") {
      return replyOk({ totalRowCount: 0, pageCount: 0, pageNo: 1, rowList: [] });
    }
  });

  const fakeCanvasReader = async () => ({
    provider: "canvas",
    time: Date.now(),
    courses: [{ id: 101, name: "高等数学" }, { id: 102, name: "线性代数" }],
    assignments: [],
    notices: [],
    events: [],
    planned: [],
    errors: []
  });

  const common = {
    stateDir: sb.stateDir,
    loadDotEnv: false,
    env: {},
    credentials: { canvasToken: "CV_TOK", aihaokeToken: "AI_TOK" },
    aihaokeOrigin: aiSrv.origin,
    canvasReader: fakeCanvasReader,
    savePack: sb.savePack,
    build: sb.build
  };

  const r1 = await syncOnce(common);
  assert.equal(r1.ok, true);
  const baseline9001 = sb.snapshotFiles()["learning-9001.json"];
  assert.ok(baseline9001);

  licenseExpired = true;
  const r2 = await syncOnce(common);
  assert.equal(r2.status, STATUS.PARTIAL);
  assert.equal(r2.needsReauth, false, "Course runtime license expiry must NOT trigger reauth!");
  assert.equal(r2.shouldNotifyReauth, false);
  assert.equal(r2.state.auth.aihaoke.status, "valid");
  assert.equal(r2.learning.status, AIHAOKE_STATUS.COURSE_LICENSE_EXPIRED);
  assert.equal(r2.learning.savedCount, 1);
  assert.equal(sb.snapshotFiles()["learning-9001.json"], baseline9001, "Old learning-9001.json must stay byte-for-byte intact");
});

test("8. 纯函数边界验证：北京时间规范化、公告文本清洗与凭证脱敏", () => {
  assert.deepEqual(normalizeBeijingTime(null), { value: null, valid: true, ms: null });
  assert.deepEqual(normalizeBeijingTime(""), { value: null, valid: true, ms: null });
  assert.equal(normalizeBeijingTime("2026-12-28 00:00").value, "2026-12-28 00:00:00");
  assert.equal(normalizeBeijingTime("2026/12/28 8:05:09").value, "2026-12-28 08:05:09");
  assert.equal(normalizeBeijingTime("2026-12-27T16:00:00Z").value, "2026-12-28 00:00:00");
  assert.equal(normalizeBeijingTime("2026-02-30 10:00:00").valid, false);
  assert.equal(normalizeBeijingTime("not-a-time").valid, false);

  const cleaned = plainBulletinText("<h1>通知</h1><p>时间：周五<br>附件：https://example.com/a?token=123</p><style>body{}</style>");
  assert.equal(cleaned, "通知\n时间：周五\n附件：[链接见原文]");

  const redacted = redactSecrets("err Bearer abcdef1234567890 ?ticket=T123 eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0.sig MYSECRET", ["MYSECRET"]);
  assert.ok(!redacted.includes("abcdef1234567890"));
  assert.ok(!redacted.includes("T123"));
  assert.ok(!redacted.includes("eyJhbGci"));
  assert.ok(!redacted.includes("MYSECRET"));
});

test("9. 端到端链路：autoDiscover + 缓存跨轮复用、discoverySummary 降级兼容、单课网络超时与发现故障隔离", async t => {
  const { canvasOrigin, lmsOrigin } = await startMockDiscoveryCluster(t, {
    canvasToken: "CV_AUTO_TOK",
    sisByCourseId: {
      101: "SIS-MATH",
      102: "SIS-LA",
      103: "SIS-PE"
    },
    courseInfoBySis: {
      "SIS-MATH": { status: 200, courseInfo: [{ name: "高等数学", link: "https://sjtu.aihaoke.net/api/auth/unified/toAuth?course=1001&class=9001" }] },
      "SIS-LA": { status: 200, courseInfo: [{ name: "线性代数", link: "https://sjtu.aihaoke.net/api/auth/unified/toAuth?course=1002&class=9002" }] },
      "SIS-PE": { status: 400 }
    }
  });

  let timeoutClass = null;
  const aiSrv = await startMockAihaokeServer(t, async ({ path: p, body, replyOk }) => {
    if (p === "/api/auth/queryCurrentUserInfo") return replyOk({ roles: ["student"], token: "AI_AUTO_TOK", ticket: "AI_AUTO_TKT" });
    if (p === "/api/auth/getTicket") return replyOk({ data: "AI_AUTO_TKT" });
    if (p === "/api/teach/instance/listMyClass") {
      return replyOk({
        totalRowCount: 2,
        pageCount: 1,
        pageNo: 1,
        teachClassResponseList: [
          { classId: 9001, instanceId: 1001, instanceName: "高等数学（上）", className: "高数1班", semesterName: "2026-2027-1" },
          { classId: 9002, instanceId: 1002, instanceName: "线性代数", className: "线代2班", semesterName: "2026-2027-1" }
        ]
      });
    }
    if (p === "/api/learn/task/listTask") {
      if (timeoutClass === body.classId) {
        await new Promise(r => setTimeout(r, 150));
      }
      return replyOk({
        totalRowCount: 1,
        pageCount: 1,
        pageNo: 1,
        rowList: [{ taskId: body.classId, taskName: `作业-${body.classId}`, beginTime: "2026-12-01 08:00:00", endTime: "2027-01-10 23:59:00", requireFlag: 1, doneFlag: 0 }]
      });
    }
    if (p === "/api/learn/bulletin/queryClassBulletin") {
      return replyOk({
        totalRowCount: 1,
        pageCount: 1,
        pageNo: 1,
        rowList: [{ bulletinId: body.classId + 50, title: `公告-${body.classId}`, content: "正常公告正文", publishTime: "2026-12-28 12:00:00" }]
      });
    }
  });

  const canvasCourses = [
    { id: 101, name: "高等数学（上）", semester: "2026-2027-1" },
    { id: 102, name: "线性代数", semester: "2026-2027-1" },
    { id: 103, name: "体育", semester: "2026-2027-1" }
  ];

  // 9a. Full autoDiscover end-to-end produces reusable mappingSnapshot
  const r1 = await collectAllAihaokeHttp({
    token: "AI_AUTO_TOK",
    canvasToken: "CV_AUTO_TOK",
    autoDiscover: true,
    canvasCourses,
    canvasOrigin,
    lmsOrigin,
    aihaokeOrigin: aiSrv.origin,
    allowHost: h => h === "127.0.0.1"
  });
  assert.equal(r1.discoveryMode, "full");
  assert.equal(r1.needsRediscovery, false);
  assert.equal(r1.summary.matchedClassCount, 2);
  assert.equal(r1.summary.discoveredNotEnabledCount, 1);
  assert.equal(r1.packs.length, 2);
  assert.equal(r1.bulletinPacks.length, 2);
  assert.ok(r1.mappingSnapshot && r1.mappingSnapshot.version === 1);

  // 9b. Next round reuses mappingSnapshot without hitting Canvas LTI at all
  const r2 = await collectAllAihaokeHttp({
    token: "AI_AUTO_TOK",
    canvasCourses,
    mappingCache: r1.mappingSnapshot,
    aihaokeOrigin: aiSrv.origin
  });
  assert.equal(r2.discoveryMode, "cached");
  assert.equal(r2.needsRediscovery, false);
  assert.equal(r2.summary.matchedClassCount, 2);

  // 9c. Existing sync.cjs summary-only input still collects all authorized classes while marking needs_verification
  const rSummary = await collectAllAihaokeHttp({
    token: "AI_AUTO_TOK",
    canvasResult: { courses: canvasCourses },
    discoverySummary: [
      { canvasCourseId: 101, hasAihaoke: true, status: "enabled" },
      { canvasCourseId: 102, hasAihaoke: true, status: "enabled" },
      { canvasCourseId: 103, hasAihaoke: false, status: "not_enabled" }
    ],
    aihaokeOrigin: aiSrv.origin
  });
  assert.equal(rSummary.discoveryMode, "summary_only");
  assert.equal(rSummary.needsRediscovery, true);
  assert.equal(rSummary.packs.length, 2, "Must still collect all authorized AI classes even without entries");
  assert.equal(rSummary.bulletinPacks.length, 2);
  assert.equal(rSummary.summary.needsVerificationCount, 2);
  assert.equal(rSummary.unmatchedClasses.length, 2);

  // 9d. Per-course network timeout isolates failed class (9001) without breaking healthy class (9002)
  timeoutClass = 9001;
  const rTimeout = await collectAllAihaokeHttp({
    token: "AI_AUTO_TOK",
    canvasCourses,
    mappingCache: r1.mappingSnapshot,
    aihaokeOrigin: aiSrv.origin,
    timeoutMs: 60
  });
  timeoutClass = null;
  const c9001 = rTimeout.courses.find(c => c.aiCourseId === 9001);
  const c9002 = rTimeout.courses.find(c => c.aiCourseId === 9002);
  assert.equal(c9001.taskStatus, STATUS.NETWORK_ERROR);
  assert.equal(c9001.keepPreviousTasks, true);
  assert.equal(c9002.taskStatus, STATUS.OK);
  assert.equal(rTimeout.packs.map(p => p.aiCourseId).join(","), "9002");

  // 9e. Discovery failure (bad Canvas token during autoDiscover) degrades discovery gracefully without blocking AI class collection
  const rDiscFail = await collectAllAihaokeHttp({
    token: "AI_AUTO_TOK",
    canvasToken: "WRONG_CANVAS_TOKEN",
    autoDiscover: true,
    canvasCourses,
    canvasOrigin,
    lmsOrigin,
    aihaokeOrigin: aiSrv.origin,
    allowHost: h => h === "127.0.0.1"
  });
  assert.equal(rDiscFail.summary.discoveryFailedCount, 3);
  assert.equal(rDiscFail.packs.length, 2, "Discovery failure must not block reading authorized AI classes");
});
