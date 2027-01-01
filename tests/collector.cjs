"use strict";
// End-to-end pure-HTTP collector test (zero browser, zero Playwright, zero external calls).
// Verifies Canvas REST API pagination + AI 好课 multi-page tasks -> feeds.parse normalization.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { readCanvasHttp } = require("../collector/canvas-http.cjs");
const { collectAllAihaokeHttp } = require("../collector/aihaoke-http.cjs");
const { parse } = require("../app/feeds.js");

test("纯 HTTP 零浏览器读取 Canvas 分页作业与 AI 好课两页任务并正确归一化", async t => {
  let canvasBase = "";
  let aiBase = "";
  const actions = [];

  const canvasServer = http.createServer((req, res) => {
    const u = new URL(req.url, canvasBase);
    actions.push(req.method + " " + u.pathname);
    if (req.headers.authorization !== "Bearer TEST_CANVAS_TOKEN") {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ errors: [{ message: "unauthorized" }] }));
    }
    if (u.pathname === "/api/v1/users/self") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ id: 42 }));
    }
    if (u.pathname === "/api/v1/dashboard/dashboard_cards") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end("while(1);" + JSON.stringify([{ enrollmentType: "StudentEnrollment", shortName: "高等数学I", id: 1 }]));
    }
    if (u.pathname === "/api/v1/courses") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify([
        { id: 1, name: "高等数学I", enrollments: [{ type: "student" }] },
        { id: 2, name: "概率统计（未收藏新课）", enrollments: [{ type: "student" }] }
      ]));
    }
    if (u.pathname === "/api/v1/courses/1/assignments") {
      if (!u.searchParams.has("page")) {
        res.writeHead(200, {
          "Content-Type": "application/json",
          Link: `<${canvasBase}${u.pathname}?page=2>; rel="next"`
        });
        return res.end(JSON.stringify([
          { id: 3, name: "任务一", submission_types: ["online_upload"], submission: { workflow_state: "submitted", ignoredField: "excluded" } }
        ]));
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify([{ id: 4, name: "无截止作业", submission_types: ["online_upload"] }]));
    }
    if (u.pathname.startsWith("/api/v1/")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end("[]");
    }
    res.writeHead(404);
    res.end();
  });

  const aiServer = http.createServer(async (req, res) => {
    const u = new URL(req.url, aiBase);
    let raw = "";
    for await (const chunk of req) raw += chunk.toString("utf8");
    const body = raw ? JSON.parse(raw) : {};
    const okJson = data => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: 200, msg: "操作成功", data }));
    };

    if (req.headers.authorization !== "Bearer TEST_AI_TOKEN") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ code: 401, msg: "未登录" }));
    }
    if (u.pathname === "/api/auth/queryCurrentUserInfo") return okJson({ roles: ["student"], token: "TEST_AI_TOKEN", ticket: "TICKET_1" });
    if (u.pathname === "/api/auth/getTicket") return okJson({ data: "TICKET_2" });
    if (u.pathname === "/api/teach/instance/listMyClass") {
      return okJson({
        teachClassResponseList: [
          { classId: 9001, instanceId: 1001, instanceName: "高等数学 上", className: "高数1班" }
        ]
      });
    }
    if (u.pathname === "/api/learn/task/listTask") {
      const i = Number(body.page?.pageNo || 1);
      return okJson({
        totalRowCount: 2,
        pageCount: 2,
        pageNo: i,
        rowList: [{
          taskId: i,
          taskName: "样本" + i,
          requireFlag: 2 - i,
          doneFlag: 2 - i,
          endTime: "2026-12-28 00:00:00",
          ignoredField: "excluded"
        }]
      });
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise(r => canvasServer.listen(0, "127.0.0.1", r));
  await new Promise(r => aiServer.listen(0, "127.0.0.1", r));
  t.after(() => { canvasServer.close(); aiServer.close(); });
  canvasBase = "http://127.0.0.1:" + canvasServer.address().port;
  aiBase = "http://127.0.0.1:" + aiServer.address().port;

  const canvasPack = await readCanvasHttp({ token: "TEST_CANVAS_TOKEN", canvasOrigin: canvasBase });
  assert.equal(canvasPack.courses.length, 2, "Should union dashboard cards and unfavorited active courses");
  assert.equal(canvasPack.assignments.length, 2);
  assert.deepEqual(canvasPack.errors, []);

  const aiResult = await collectAllAihaokeHttp({ token: "TEST_AI_TOKEN", aihaokeOrigin: aiBase });
  assert.equal(aiResult.packs.length, 1);
  const mathPack = aiResult.packs[0].pack;
  assert.equal(mathPack.total, 2);
  assert.deepEqual(parse(mathPack).rows.map(r => r.kind), ["task", "resource"]);
  assert.equal(parse(canvasPack).rows.length, 2);
  assert.ok(!JSON.stringify([mathPack, canvasPack]).includes("excluded"));
  assert.ok(actions.every(a => a.startsWith("GET ")));
});
