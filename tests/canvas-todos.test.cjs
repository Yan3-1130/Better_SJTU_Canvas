"use strict";
// SYNC-001-A · Canvas 侧栏与「显示全部」待办覆盖测试（纯 Node.js、本地模拟服务、全虚构数据）。
// 不访问真实 Canvas、不读取 private/、不启动浏览器，只允许 GET。

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { readCanvasHttp } = require("../collector/canvas-http.cjs");
const { parse } = require("../app/feeds.js");
const { syncOnce, STATUS } = require("../collector/sync.cjs");

const TOKEN = "TEST_CANVAS_TOKEN";
// 北京时间 2027-01-01 02:00（UTC 2026-12-31 18:00），避开运行时刻的未来时间校验。
const NOW = Date.parse("2027-01-01T02:00:00+08:00");
const SIDEBAR_START = "2026-12-17T16:00:00.000Z"; // 北京时间 2026-12-18 00:00
const FUTURE_START = "2026-12-31T16:00:00.000Z"; // 北京时间 2027-01-01 00:00
const PAST_END = "2026-12-31T18:00:00.000Z"; // NOW

function at(day, time) {
  return new Date(`${day}T${time}:00+08:00`).toISOString();
}

const COURSE_NAMES = {
  101: "高等数学I",
  202: "线性代数",
  303: "体育",
  404: "概率统计（未收藏）",
  505: "已结束课程"
};

function buildFixture() {
  const assignments = [
    { id: 601, course: 101, name: "同名作业", due: at("2026-12-29", "23:59"), state: "unsubmitted" },
    { id: 602, course: 202, name: "同名作业", due: at("2027-01-02", "23:59"), state: "unsubmitted" },
    { id: 603, course: 101, name: "三周前的旧作业", due: at("2026-09-15", "23:59"), state: "unsubmitted" },
    { id: 604, course: 101, name: "远未来作业", due: at("2027-05-15", "23:59"), state: "unsubmitted" },
    {
      id: 605,
      course: 303,
      name: "已提交作业",
      due: at("2026-12-26", "23:59"),
      state: "submitted",
      submittedAt: at("2026-12-24", "12:00")
    },
    { id: 606, course: 404, name: "已手动标记完成作业", due: at("2026-12-27", "09:00"), state: "unsubmitted" },
    { id: 610, course: 404, name: "无截止时间作业", due: null, state: "unsubmitted" },
    { id: 612, course: 101, name: "未发布作业", due: at("2026-12-30", "23:59"), state: "unsubmitted", published: false }
  ];

  const announcements = [
    { id: 2001, course: 101, title: "公告一", posted: at("2026-12-20", "09:00") },
    { id: 2002, course: 202, title: "公告二", posted: at("2026-12-21", "10:00") },
    { id: 2003, course: 303, title: "公告三", posted: at("2026-12-22", "09:00") },
    { id: 2004, course: 404, title: "公告四", posted: at("2026-12-23", "09:00") },
    { id: 2005, course: 101, title: "公告五", posted: at("2026-12-24", "09:00") },
    { id: 2006, course: 202, title: "公告六", posted: at("2026-12-25", "09:00") },
    { id: 2007, course: 101, title: "已标记完成的公告", posted: at("2026-12-19", "09:00") },
    { id: 2202, course: 202, title: "一个月前的旧公告", posted: at("2026-10-01", "09:00") }
  ];

  const calendarEvents = [
    {
      id: 1001,
      course: 303,
      title: "体育测试",
      start: at("2027-01-05", "10:00"),
      end: at("2027-01-05", "11:00"),
      place: "体育馆"
    },
    {
      id: 1003,
      course: 101,
      title: "远未来课程活动",
      start: at("2027-04-01", "10:00"),
      end: at("2027-04-01", "11:00"),
      place: "线上"
    },
    {
      id: 1002,
      course: null,
      group: 77,
      title: "小组活动",
      start: at("2027-01-06", "10:00"),
      end: at("2027-01-06", "11:00"),
      place: "学生活动中心"
    }
  ];

  const quizzes = {
    101: [
      {
        id: 3001,
        course: 101,
        title: "第二周加分测验",
        due: at("2026-12-28", "23:59"),
        unlock: at("2026-12-21", "00:00"),
        lock: at("2026-12-29", "00:00"),
        quizType: "practice_quiz"
      }
    ],
    202: [
      {
        id: 1302,
        course: 202,
        title: "第三周加分测验",
        due: at("2027-01-03", "23:59"),
        unlock: at("2026-12-28", "00:00"),
        lock: at("2027-01-04", "00:00"),
        quizType: "practice_quiz"
      },
      {
        id: 1303,
        course: 202,
        title: "远未来独立测验",
        due: at("2027-05-01", "23:59"),
        unlock: at("2027-04-20", "00:00"),
        lock: at("2027-05-02", "00:00"),
        quizType: "practice_quiz"
      },
      {
        id: 1304,
        course: 202,
        title: "上学期独立测验",
        due: at("2026-09-20", "23:59"),
        unlock: at("2026-09-10", "00:00"),
        lock: at("2026-09-21", "00:00"),
        quizType: "practice_quiz"
      }
    ]
  };

  const assignmentById = new Map(assignments.map(a => [a.id, a]));
  const quizById = new Map();
  for (const rows of Object.values(quizzes)) for (const q of rows) quizById.set(q.id, q);

  function plannerAssignment(id, extras = {}) {
    const a = assignmentById.get(id);
    return {
      context_type: "Course",
      course_id: a.course,
      group_id: null,
      planner_override: extras.markedComplete
        ? {
            id: 9000 + id,
            plannable_type: "assignment",
            plannable_id: id,
            marked_complete: true,
            dismissed: false
          }
        : null,
      submissions: {
        submitted: a.state === "submitted",
        excused: false,
        graded: false,
        late: false,
        missing: false,
        needs_grading: false,
        has_feedback: false,
        new_activity: false
      },
      plannable_id: id,
      plannable_type: "assignment",
      plannable: {
        id,
        title: a.name,
        course_id: a.course,
        due_at: a.due,
        created_at: at("2026-12-01", "08:00"),
        points_possible: 10
      },
      plannable_date: a.due,
      html_url: `/courses/${a.course}/assignments/${id}`,
      context_name: COURSE_NAMES[a.course],
      new_activity: false
    };
  }

  function plannerAnnouncement(id, extras = {}) {
    const a = announcements.find(x => x.id === id);
    return {
      context_type: "Course",
      course_id: a.course,
      group_id: null,
      planner_override: extras.markedComplete
        ? {
            id: 9100 + id,
            plannable_type: "announcement",
            plannable_id: id,
            marked_complete: true,
            dismissed: false
          }
        : null,
      submissions: false,
      plannable_id: id,
      plannable_type: "announcement",
      plannable: {
        id,
        title: a.title,
        course_id: a.course,
        created_at: a.posted,
        updated_at: a.posted,
        read_state: "unread"
      },
      plannable_date: a.posted,
      html_url: `/courses/${a.course}/discussion_topics/${id}`,
      context_name: COURSE_NAMES[a.course],
      new_activity: false
    };
  }

  function plannerQuiz(id) {
    const q = quizById.get(id);
    return {
      context_type: "Course",
      course_id: q.course,
      group_id: null,
      planner_override: null,
      submissions: false,
      plannable_id: id,
      plannable_type: "quiz",
      // 刻意不在 plannable 里重复 unlock_at/lock_at/quiz_type，强迫从课程测验接口补全。
      plannable: {
        id,
        title: q.title,
        course_id: q.course,
        due_at: q.due,
        created_at: at("2026-12-01", "08:00"),
        points_possible: 5
      },
      plannable_date: q.due,
      html_url: `/courses/${q.course}/quizzes/${id}`,
      context_name: COURSE_NAMES[q.course],
      new_activity: false
    };
  }

  const plannerItems = [
    plannerAnnouncement(2007, { markedComplete: true }),
    plannerAnnouncement(2001),
    plannerAnnouncement(2002),
    plannerAnnouncement(2003),
    plannerAnnouncement(2004),
    plannerAnnouncement(2005),
    plannerAnnouncement(2006),
    plannerAnnouncement(2202),
    plannerAssignment(605),
    plannerAssignment(606, { markedComplete: true }),
    plannerQuiz(3001),
    plannerAssignment(601),
    plannerAssignment(602),
    plannerAssignment(603),
    plannerAssignment(604),
    plannerQuiz(1302),
    plannerQuiz(1303),
    plannerQuiz(1304),
    {
      context_type: "Course",
      course_id: 202,
      group_id: null,
      planner_override: null,
      submissions: false,
      plannable_id: 801,
      plannable_type: "wiki_page",
      plannable: { id: 801, title: "待读课程页面", course_id: 202, todo_date: at("2026-12-30", "09:00"), created_at: at("2026-12-01", "08:00") },
      plannable_date: at("2026-12-30", "09:00"),
      html_url: "/courses/202/pages/guided-page",
      context_name: COURSE_NAMES[202],
      new_activity: false
    },
    {
      context_type: "User",
      course_id: null,
      group_id: null,
      planner_override: null,
      submissions: false,
      plannable_id: 901,
      plannable_type: "planner_note",
      plannable: {
        id: 901,
        title: "个人计划笔记",
        course_id: null,
        user_id: 42,
        todo_date: at("2026-12-31", "09:00"),
        details: "仅本账号可见的合成笔记",
        created_at: at("2026-12-01", "08:00")
      },
      plannable_date: at("2026-12-31", "09:00"),
      html_url: null,
      context_name: null,
      new_activity: false
    },
    {
      context_type: "Course",
      course_id: 202,
      group_id: null,
      planner_override: null,
      submissions: false,
      plannable_id: 802,
      plannable_type: "discussion_topic",
      plannable: {
        id: 802,
        title: "讨论区任务",
        course_id: 202,
        todo_date: at("2027-01-04", "09:00"),
        posted_at: at("2026-12-28", "09:00"),
        created_at: at("2026-12-28", "09:00")
      },
      plannable_date: at("2027-01-04", "09:00"),
      html_url: "/courses/202/discussion_topics/802",
      context_name: COURSE_NAMES[202],
      new_activity: false
    },
    {
      context_type: "Course",
      course_id: 303,
      group_id: null,
      planner_override: null,
      submissions: false,
      plannable_id: 1001,
      plannable_type: "calendar_event",
      plannable: {
        id: 1001,
        title: "体育测试",
        course_id: 303,
        start_at: at("2027-01-05", "10:00"),
        end_at: at("2027-01-05", "11:00"),
        all_day: false,
        location_name: "体育馆",
        created_at: at("2026-12-01", "08:00"),
        workflow_state: "active"
      },
      plannable_date: at("2027-01-05", "10:00"),
      html_url: "/calendar?event_id=1001",
      context_name: COURSE_NAMES[303],
      new_activity: false
    },
    {
      context_type: "Group",
      course_id: null,
      group_id: 77,
      planner_override: null,
      submissions: false,
      plannable_id: 1002,
      plannable_type: "calendar_event",
      plannable: {
        id: 1002,
        title: "小组活动",
        course_id: null,
        start_at: at("2027-01-06", "10:00"),
        end_at: at("2027-01-06", "11:00"),
        all_day: false,
        location_name: "学生活动中心",
        created_at: at("2026-12-01", "08:00"),
        workflow_state: "active"
      },
      plannable_date: at("2027-01-06", "10:00"),
      html_url: "/calendar?event_id=1002",
      context_name: "合成小组",
      new_activity: false
    },
    {
      context_type: "Course",
      course_id: 404,
      group_id: null,
      planner_override: null,
      submissions: false,
      plannable_id: 1101,
      plannable_type: "future_unknown_type",
      plannable: {
        id: 1101,
        title: "未知类型待办",
        course_id: 404,
        todo_date: at("2027-01-08", "09:00"),
        created_at: at("2026-12-01", "08:00")
      },
      plannable_date: at("2027-01-08", "09:00"),
      html_url: "/courses/404/unknown/1101",
      context_name: COURSE_NAMES[404],
      new_activity: false
    },
    {
      context_type: "Course",
      course_id: 101,
      group_id: null,
      planner_override: null,
      submissions: false,
      plannable_id: 1003,
      plannable_type: "calendar_event",
      plannable: {
        id: 1003,
        title: "远未来课程活动",
        course_id: 101,
        start_at: at("2027-04-01", "10:00"),
        end_at: at("2027-04-01", "11:00"),
        all_day: false,
        location_name: "线上",
        created_at: at("2026-12-01", "08:00"),
        workflow_state: "active"
      },
      plannable_date: at("2027-04-01", "10:00"),
      html_url: "/calendar?event_id=1003",
      context_name: COURSE_NAMES[101],
      new_activity: false
    },
    {
      context_type: "Course",
      course_id: 404,
      group_id: null,
      planner_override: null,
      submissions: false,
      plannable_id: 1150,
      plannable_type: "future_unknown_type",
      plannable: {
        id: 1150,
        title: "无日期未知待办",
        course_id: 404,
        created_at: at("2026-12-01", "08:00")
      },
      plannable_date: null,
      html_url: "/courses/404/unknown/1150",
      context_name: COURSE_NAMES[404],
      new_activity: false
    }
  ];

  function assignmentApiJson(a, extras = {}) {
    return {
      id: a.id,
      name: a.name,
      course_id: a.course,
      due_at: a.due,
      unlock_at: extras.unlock || null,
      lock_at: extras.lock || null,
      created_at: at("2026-12-01", "08:00"),
      points_possible: 10,
      submission_types: ["online_upload"],
      is_quiz_assignment: false,
      published: a.published !== false,
      html_url: `/courses/${a.course}/assignments/${a.id}`,
      description: `<p>${a.name}说明</p>`,
      ...(extras.plannerOverride ? { planner_override: extras.plannerOverride } : {})
    };
  }

  const missingSubmissions = [
    assignmentApiJson(assignmentById.get(601)),
    assignmentApiJson(assignmentById.get(603)),
    assignmentApiJson(assignmentById.get(606), {
      plannerOverride: {
        id: 9606,
        plannable_type: "Assignment",
        plannable_id: 606,
        marked_complete: true,
        dismissed: false
      }
    }),
    {
      id: 950,
      course_id: 505,
      name: "已结束课程缺交作业",
      due_at: at("2026-11-10", "23:59"),
      unlock_at: null,
      lock_at: null,
      created_at: at("2026-11-01", "08:00"),
      points_possible: 5,
      submission_types: ["online_upload"],
      is_quiz_assignment: false,
      published: true,
      html_url: "/courses/505/assignments/950",
      description: "<p>不在本次在读课程并集中的合成记录</p>"
    }
  ];

  const todoItems = [
    {
      type: "submitting",
      assignment: assignmentApiJson(assignmentById.get(601)),
      course_id: 101,
      context_type: "course",
      context_name: COURSE_NAMES[101],
      html_url: "/courses/101/assignments/601#submit",
      ignore: "/api/v1/users/self/todo/ignore/assignment_601/submitting",
      ignore_permanently: "/api/v1/users/self/todo/ignore/assignment_601/submitting?permanent=1"
    }
  ];

  return {
    cards: [
      { enrollmentType: "StudentEnrollment", shortName: "高等数学I", originalName: "高等数学I", id: 101 },
      { enrollmentType: "StudentEnrollment", shortName: "线性代数", originalName: "线性代数", id: 202 },
      { enrollmentType: "StudentEnrollment", shortName: "体育", originalName: "体育", id: 303 }
    ],
    activeCourses: [
      { id: 101, name: "高等数学I", enrollments: [{ type: "student" }] },
      { id: 202, name: "线性代数", enrollments: [{ type: "student" }] },
      { id: 303, name: "体育", enrollments: [{ type: "student" }] },
      { id: 404, name: "概率统计（未收藏）", enrollments: [{ type: "student" }] }
    ],
    assignments,
    assignmentsByCourse: {
      101: assignments.filter(a => a.course === 101),
      202: assignments.filter(a => a.course === 202),
      303: assignments.filter(a => a.course === 303),
      404: assignments.filter(a => a.course === 404)
    },
    announcements,
    calendarEvents,
    quizzes,
    quizzesByCourse: quizzes,
    plannerItems,
    missingSubmissions,
    todoItems,
    assignmentApiJson,
    helper: { plannerAssignment, plannerQuiz, plannerAnnouncement }
  };
}

function isFixtureComplete(item) {
  if (item.planner_override && item.planner_override.marked_complete === true) return true;
  return !!(item.submissions && item.submissions.submitted === true);
}

function parseDateParam(value, kind) {
  if (value == null || value === "") return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return Date.parse(value + (kind === "end" ? "T23:59:59.999+08:00" : "T00:00:00+08:00"));
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function startMockCanvas(t, fixture, overrides = {}) {
  const state = { maxPageSize: 100, fail: null, omitNextLink: null, ...overrides };
  const requests = [];
  let origin = "";

  function paramList(q, key) {
    if (!(key in q)) return [];
    return Array.isArray(q[key]) ? q[key] : [q[key]];
  }

  function sendJson(res, status, payload, headers = {}) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...headers });
    res.end(JSON.stringify(payload));
  }

  function paginate(rows, u, q, res, opts = {}) {
    const perPage = Math.max(1, Math.min(Number(q.per_page) || 50, state.maxPageSize));
    const page = Math.max(1, Number(q.page) || 1);
    const start = (page - 1) * perPage;
    const slice = rows.slice(start, start + perPage);
    const headers = {};
    if (opts.totalHeader && page === 1) headers["X-Total-Items"] = String(rows.length);
    const hasNext = start + perPage < rows.length;
    const omit =
      typeof state.omitNextLink === "function" && state.omitNextLink({ path: u.pathname, params: q, query: q, page });
    if (hasNext && !omit) {
      const next = new URL(u.pathname + u.search, origin);
      next.searchParams.set("page", String(page + 1));
      headers.Link = `<${next.href}>; rel="next"`;
    }
    sendJson(res, 200, slice, headers);
  }

  function handle(req, res) {
    const u = new URL(req.url, origin);
    const q = {};
    for (const [k, v] of u.searchParams) {
      if (k.endsWith("[]")) {
        (q[k] = q[k] || []).push(v);
      } else if (k in q) {
        q[k] = Array.isArray(q[k]) ? [...q[k], v] : [q[k], v];
      } else {
        q[k] = v;
      }
    }
    const info = { method: req.method, path: u.pathname, query: q, search: u.search };
    requests.push(info);

    if (req.headers.authorization !== "Bearer " + TOKEN) {
      return sendJson(res, 401, { errors: [{ message: "Invalid access token" }] });
    }
    if (typeof state.fail === "function") {
      const status = state.fail(info);
      if (status) return sendJson(res, status, { errors: [{ message: "injected failure" }] });
    }

    if (u.pathname === "/api/v1/users/self" && req.method === "GET") {
      return sendJson(res, 200, { id: 42, name: "隐私姓名不应泄露" });
    }
    if (u.pathname === "/api/v1/dashboard/dashboard_cards" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      return res.end("while(1);" + JSON.stringify(fixture.cards));
    }
    if (u.pathname === "/api/v1/courses" && req.method === "GET") {
      return sendJson(res, 200, fixture.activeCourses);
    }
    if (u.pathname === "/api/v1/announcements" && req.method === "GET") {
      const codes = new Set(paramList(q, "context_codes[]"));
      const from = parseDateParam(q.start_date, "start");
      const to = parseDateParam(q.end_date, "end");
      const rows = fixture.announcements
        .filter(a => codes.has(`course_${a.course}`))
        .filter(a => {
          const t = Date.parse(a.posted);
          if (from != null && t < from) return false;
          if (to != null && t > to) return false;
          return t <= NOW;
        })
        .map(a => ({
          id: a.id,
          title: a.title,
          message: `<p>${a.title}正文</p>`,
          posted_at: a.posted,
          created_at: a.posted,
          updated_at: a.posted,
          context_code: `course_${a.course}`,
          read_state: "unread",
          published: true,
          attachments: []
        }));
      return paginate(rows, u, q, res);
    }
    if (u.pathname === "/api/v1/calendar_events" && req.method === "GET") {
      const codes = new Set(paramList(q, "context_codes[]"));
      const from = parseDateParam(q.start_date, "start");
      const to = parseDateParam(q.end_date, "end");
      const rows = fixture.calendarEvents
        .filter(e => e.course != null && codes.has(`course_${e.course}`))
        .filter(e => {
          const t = Date.parse(e.start);
          if (from != null && t < from) return false;
          if (to != null && t > to) return false;
          return true;
        })
        .map(e => ({
          id: e.id,
          title: e.title,
          start_at: e.start,
          end_at: e.end,
          all_day: false,
          location_name: e.place || "",
          context_code: `course_${e.course}`,
          workflow_state: "active"
        }));
      return paginate(rows, u, q, res);
    }
    let m = u.pathname.match(/^\/api\/v1\/courses\/(\d+)\/assignments$/);
    if (m && req.method === "GET") {
      const cid = Number(m[1]);
      const rows = (fixture.assignmentsByCourse[cid] || []).map(a => ({
        ...fixture.assignmentApiJson(a),
        submission: a.state === "submitted"
          ? { workflow_state: "submitted", submitted_at: a.submittedAt }
          : { workflow_state: "unsubmitted" }
      }));
      return paginate(rows, u, q, res);
    }
    m = u.pathname.match(/^\/api\/v1\/courses\/(\d+)\/quizzes$/);
    if (m && req.method === "GET") {
      const cid = Number(m[1]);
      const rows = (fixture.quizzesByCourse[cid] || []).map(quiz => ({
        id: quiz.id,
        title: quiz.title,
        due_at: quiz.due,
        unlock_at: quiz.unlock,
        lock_at: quiz.lock,
        quiz_type: quiz.quizType,
        assignment_id: null,
        published: true,
        points_possible: 5
      }));
      return paginate(rows, u, q, res);
    }
    m = u.pathname.match(/^\/api\/v1\/courses\/(\d+)\/discussion_topics\/(\d+)$/);
    if (m && req.method === "GET") {
      const cid = Number(m[1]);
      const tid = Number(m[2]);
      const a = fixture.announcements.find(x => x.id === tid && x.course === cid);
      if (!a) return sendJson(res, 404, { errors: [{ message: "not found" }] });
      return sendJson(res, 200, {
        id: a.id,
        title: a.title,
        message: `<p>${a.title}正文</p>`,
        posted_at: a.posted,
        created_at: a.posted,
        updated_at: a.posted,
        read_state: "unread",
        published: true,
        attachments: []
      });
    }
    if (u.pathname === "/api/v1/planner/items" && req.method === "GET") {
      let start = parseDateParam(q.start_date, "start");
      let end = parseDateParam(q.end_date, "end");
      if (start == null && end == null) {
        start = Date.parse("2026-12-18T00:00:00+08:00");
        end = Date.parse("2027-01-15T00:00:00+08:00");
      }
      let rows = fixture.plannerItems.filter(item => {
        if (item.plannable_date == null) return true; // 无日期项目始终返回，验证采集器不会因缺日期丢弃
        const t = Date.parse(item.plannable_date);
        if (start != null && t < start) return false;
        if (end != null && t > end) return false;
        return true;
      });
      if (q.filter === "incomplete_items") rows = rows.filter(item => !isFixtureComplete(item));
      const dir = q.order === "desc" ? -1 : 1;
      rows = [...rows].sort((a, b) => {
        const ad = a.plannable_date == null ? Number.POSITIVE_INFINITY : Date.parse(a.plannable_date);
        const bd = b.plannable_date == null ? Number.POSITIVE_INFINITY : Date.parse(b.plannable_date);
        if (ad !== bd) return (ad - bd) * dir;
        return (Number(a.plannable_id) - Number(b.plannable_id)) * dir;
      });
      return paginate(rows, u, q, res, { totalHeader: true });
    }
    if (u.pathname === "/api/v1/users/self/todo" && req.method === "GET") {
      return paginate(fixture.todoItems, u, q, res);
    }
    if (u.pathname === "/api/v1/users/self/missing_submissions" && req.method === "GET") {
      return paginate(fixture.missingSubmissions, u, q, res);
    }
    return sendJson(res, 404, { errors: [{ message: "not found" }] });
  }

  const server = http.createServer((req, res) => {
    try {
      handle(req, res);
    } catch (err) {
      sendJson(res, 500, { errors: [{ message: String(err && err.message || err) }] });
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      origin = "http://127.0.0.1:" + server.address().port;
      t.after(() => new Promise(done => {
        server.closeAllConnections?.();
        server.close(() => done());
      }));
      resolve({ origin, requests, state });
    });
  });
}

function makeTemp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-canvas-todos-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function identity(item) {
  const course = item.course != null ? item.course : item.course_id != null ? item.course_id : "none";
  const id = item.id != null ? item.id : item.plannable_id;
  const type = item.type || item.plannable_type;
  return `${type}:${course}:${id}`;
}

function findPlanned(pack, type, course, id) {
  return pack.planned.find(p => p.type === type && (p.course ?? null) === (course ?? null) && String(p.id) === String(id));
}

function findPlannedAnywhere(pack, type, course, id) {
  return [...pack.planned, ...(pack.plannedUnmapped || [])].find(
    p => p.type === type && (p.course ?? null) === (course ?? null) && String(p.id) === String(id)
  );
}

function expectedSidebar(fixture) {
  const start = Date.parse(SIDEBAR_START);
  return fixture.plannerItems
    .filter(item => item.plannable_date != null && !isFixtureComplete(item))
    .filter(item => Date.parse(item.plannable_date) >= start)
    .sort((a, b) => Date.parse(a.plannable_date) - Date.parse(b.plannable_date) || Number(a.plannable_id) - Number(b.plannable_id))
    .slice(0, 7)
    .map(item => `${item.plannable_type}:${item.course_id ?? "none"}:${item.plannable_id}`);
}

function sidebarFromPack(pack) {
  return pack.planned
    .filter(p => p.sources.includes("planner:sidebar") && p.completed !== true && p.date != null)
    .sort((a, b) => Date.parse(a.date) - Date.parse(b.date) || Number(a.id) - Number(b.id))
    .slice(0, 7)
    .map(identity);
}

function assertAllGet(requests) {
  assert.ok(requests.length > 0);
  for (const r of requests) assert.equal(r.method, "GET", `只允许 GET，发现 ${r.method} ${r.path}`);
  assert.ok(!requests.some(r => r.path.includes("/planner/overrides")), "不得修改 planner override");
  assert.ok(!requests.some(r => r.path.includes("/ignore")), "不得调用 ignore / 关闭待办接口");
  assert.ok(!requests.some(r => r.path.includes("/submissions") && r.method !== "GET"), "不得提交作业");
}

test("历史场景复现：侧栏 7 条（6 公告 + 1 加分测验）与个人 Todo 仅 1 条不一致，采集器仍逐项覆盖", async t => {
  const fixture = buildFixture();
  const mock = await startMockCanvas(t, fixture);

  // 旧采集器没有 todo / missingSubmissions / planned 中的未知类型；此处先断言新契约。
  const pack = await readCanvasHttp({ token: TOKEN, canvasOrigin: mock.origin, now: NOW });

  assert.deepEqual(pack.errors, []);
  assert.equal(pack.courses.length, 4, "卡片与在读课程并集应包含未收藏的 404 课程");
  assert.equal(pack.todo.length, 1, "个人 Todo 接口本次只有 1 条，不能把它当成完整待办");
  assert.ok(pack.missingSubmissions.length >= 4, "应读取个人缺交作业补充来源");

  // 对照清单：Canvas 侧栏的 7 条
  const expected = expectedSidebar(fixture);
  assert.deepEqual(expected, [
    "announcement:101:2001",
    "announcement:202:2002",
    "announcement:303:2003",
    "announcement:404:2004",
    "announcement:101:2005",
    "announcement:202:2006",
    "quiz:101:3001"
  ]);
  assert.equal(expected.length, 7);
  assert.deepEqual(sidebarFromPack(pack), expected, "采集结果应完整覆盖侧栏可见的 7 条，顺序稳定");

  // 逐项核对来源：7 条都来自 planner，而不是个人 Todo
  for (const key of expected) {
    const [, course, id] = key.split(":");
    const type = key.split(":")[0];
    const item = findPlanned(pack, type, Number(course), Number(id));
    assert.ok(item, `侧栏条目 ${key} 应保留在 planned 中`);
    assert.ok(item.sources.includes("planner:sidebar"), `${key} 应标注来自侧栏时间窗`);
    assert.ok(!item.sources.includes("users/self/todo"), `${key} 不应虚构来自个人 Todo`);
  }
  // 唯一一条个人 Todo（601）甚至不在侧栏可见的 7 条里：说明单查 Todo 必然漏项
  assert.equal(identity(pack.todo[0]), "assignment:101:601");
  assert.ok(!expected.includes(identity(pack.todo[0])));
  assert.deepEqual([...pack.todo[0].sources].sort(), [
    "assignments",
    "planner:past",
    "planner:sidebar",
    "users/self/missing_submissions",
    "users/self/todo"
  ]);

  // 已知的漏项修复后：旧时间窗之外的独立测验、旧公告、远未来课程活动也要采到
  const quizFar = findPlanned(pack, "quiz", 202, 1303);
  assert.ok(quizFar, "超出旧 +60 天窗口的独立测验应被未来窗口采到");
  assert.equal(quizFar.open, at("2027-04-20", "00:00"));
  assert.equal(quizFar.close, at("2027-05-02", "00:00"));
  assert.equal(quizFar.quizType, "practice_quiz");
  assert.ok(quizFar.sources.includes("quizzes") && quizFar.sources.includes("planner:future"));

  const quizOld = findPlanned(pack, "quiz", 202, 1304);
  assert.ok(quizOld, "超出旧 -30 天窗口的独立测验应被过去窗口采到");
  assert.ok(quizOld.sources.includes("planner:past") && quizOld.sources.includes("quizzes"));

  const oldNotice = pack.notices.find(n => n.id === 2202 && n.course === 202);
  assert.ok(oldNotice, "旧公告应通过过去时间窗的 planner 合并回 notices");
  assert.ok(oldNotice.sources.includes("planner:past"));
  assert.ok(!oldNotice.sources.includes("announcements"), "公告接口的 30 天窗口读不到它");
  assert.match(oldNotice.text, /一个月前的旧公告正文/, "旧公告正文应通过只读详情接口回填");
  assert.ok(oldNotice.sources.includes("announcement_details"));
  assert.ok(pack.coverage.sources.some(s => s.id === "announcement_details" && s.required === false && s.count === 1));

  const farEvent = pack.events.find(e => e.id === 1003 && e.course === 101);
  assert.ok(farEvent, "远未来课程活动应通过未来窗口的 planner 合并回 events");
  assert.ok(farEvent.sources.includes("planner:future"));

  // 只读与重放稳定
  assertAllGet(mock.requests);
  const replay = await readCanvasHttp({ token: TOKEN, canvasOrigin: mock.origin, now: NOW });
  assert.deepEqual(replay, pack, "同一输入重放应得到完全一致的稳定结果");
  const parsed = parse(pack);
  assert.ok(parsed.rows.some(r => r.id === "cv-101-quizzes-3001"), "feeds.parse 应可继续消费独立测验");
  assert.ok(parsed.rows.some(r => r.id === "cv-101-assignments-601"));
});

test("侧栏若包含未知类型、无课程关联与分页后的待办，同样逐项覆盖", async t => {
  const fixture = buildFixture();
  // 把 6 条公告标记完成，使侧栏前 7 条变成：测验、作业、wiki 页面、无课程笔记、作业、测验、讨论
  for (const item of fixture.plannerItems) {
    if (item.plannable_type === "announcement" && item.plannable_id >= 2001 && item.plannable_id <= 2006) {
      item.planner_override = {
        id: 9999 + item.plannable_id,
        plannable_type: "announcement",
        plannable_id: item.plannable_id,
        marked_complete: true,
        dismissed: false
      };
    }
  }
  const mock = await startMockCanvas(t, fixture);
  const pack = await readCanvasHttp({ token: TOKEN, canvasOrigin: mock.origin, now: NOW });

  const expected = expectedSidebar(fixture);
  assert.deepEqual(expected, [
    "quiz:101:3001",
    "assignment:101:601",
    "wiki_page:202:801",
    "planner_note:none:901",
    "assignment:202:602",
    "quiz:202:1302",
    "discussion_topic:202:802"
  ]);
  assert.deepEqual(sidebarFromPack(pack), expected, "侧栏包含未知类型/无课程项时也必须可按同一规则还原");

  const wiki = findPlanned(pack, "wiki_page", 202, 801);
  assert.ok(wiki && wiki.sources.includes("planner:sidebar"));
  const note = findPlanned(pack, "planner_note", null, 901);
  assert.ok(note && note.sources.includes("planner:sidebar") && note.course === null);
  const discussion = findPlanned(pack, "discussion_topic", 202, 802);
  assert.ok(discussion && discussion.sources.includes("planner:sidebar"));

  // 保留原始分类统计，解析后笔记也可见。
  assert.ok(pack.coverage.planner.unknownTypes.wiki_page >= 1);
  assert.ok(pack.coverage.planner.unknownTypes.planner_note >= 1);
  assert.ok(pack.coverage.planner.unknownTypes.discussion_topic >= 1);
  assert.ok(parse(pack).rows.some(r => r.title === "个人计划笔记"));
  assert.equal(pack.todo.length, 1);
  assert.doesNotThrow(() => parse(pack));
  assertAllGet(mock.requests);
});

test("显示全部对照：未收藏课程、未知类型、无课程/无日期、同名异项、跨窗口重复与独立测验均保留且不重复", async t => {
  const fixture = buildFixture();
  const mock = await startMockCanvas(t, fixture);
  const pack = await readCanvasHttp({ token: TOKEN, canvasOrigin: mock.origin, now: NOW });

  // 1) 逐项对照「显示全部」：fixture 中每一条 planner 待办都必须在采集结果里找到
  for (const raw of fixture.plannerItems) {
    const found = findPlannedAnywhere(pack, raw.plannable_type, raw.course_id ?? null, raw.plannable_id);
    assert.ok(found, `显示全部中的 ${identity(raw)} 未被采集器保留`);
    assert.ok(
      found.sources.some(s => s.startsWith("planner:")),
      `${identity(raw)} 应至少标注一个 planner 时间窗来源`
    );
    assert.equal(found.title, raw.plannable.title, `${identity(raw)} 标题应保留`);
    if (raw.plannable_date == null) {
      assert.equal(found.date, null, "无日期待办应保留并标明日期未知");
    } else {
      assert.equal(found.date, raw.plannable_date, `${identity(raw)} 原始安排时间应保留`);
    }
  }
  assert.equal(pack.planned.length, fixture.plannerItems.length, "跨窗口重复项应合并为一条");
  assert.equal(new Set(pack.planned.map(p => `${p.type}:${p.course}:${p.id}`)).size, pack.planned.length, "稳定编号不得重复");
  assert.deepEqual(pack.plannedUnmapped, []);

  // 与作业、公告、日历、缺交作业逐项交叉核对：每一条都要能在对应结果里找到
  for (const a of fixture.assignments.filter(x => x.published !== false)) {
    const found = pack.assignments.find(x => x.id === a.id && x.course === a.course);
    assert.ok(found, `作业 ${a.course}:${a.id} 应保留`);
    assert.ok(found.sources.includes("assignments"));
  }
  for (const a of fixture.announcements) {
    const found = pack.notices.find(n => n.id === a.id && n.course === a.course);
    assert.ok(found, `公告 ${a.course}:${a.id} 应保留（旧公告由 planner 找回）`);
  }
  for (const e of fixture.calendarEvents.filter(x => x.course != null)) {
    const found = pack.events.find(x => x.id === e.id && x.course === e.course);
    assert.ok(found, `日历活动 ${e.course}:${e.id} 应保留（窗口外活动由 planner 找回）`);
  }
  for (const m of fixture.missingSubmissions) {
    const found = pack.missingSubmissions.find(x => x.id === m.id && x.course === m.course_id);
    assert.ok(found, `缺交记录 ${m.course_id}:${m.id} 应保留`);
    assert.ok(found.sources.includes("users/self/missing_submissions"));
  }

  // 2) 时间窗口来源：旧窗口之外只由对应窗口发现；已完成/已提交项不应伪称侧栏可见
  assert.ok(findPlanned(pack, "assignment", 101, 603).sources.includes("planner:past"));
  assert.ok(findPlanned(pack, "assignment", 101, 604).sources.includes("planner:future"));
  assert.ok(findPlanned(pack, "announcement", 202, 2202).sources.includes("planner:past"));
  assert.ok(findPlanned(pack, "calendar_event", 101, 1003).sources.includes("planner:future"));

  const done = findPlanned(pack, "assignment", 303, 605);
  assert.equal(done.submitted, true);
  assert.equal(done.completed, true);
  assert.ok(!done.sources.includes("planner:sidebar"), "已提交作业不进入未完成侧栏查询");
  const marked = findPlanned(pack, "assignment", 404, 606);
  assert.equal(marked.markedComplete, true);
  assert.equal(marked.completed, true);
  assert.ok(!marked.sources.includes("planner:sidebar"));
  const doneAnnouncement = findPlanned(pack, "announcement", 101, 2007);
  assert.equal(doneAnnouncement.completed, true);
  assert.ok(!doneAnnouncement.sources.includes("planner:sidebar"));

  // 3) 同名异项按课程+编号分别保留
  const sameTitleA = findPlanned(pack, "assignment", 101, 601);
  const sameTitleB = findPlanned(pack, "assignment", 202, 602);
  assert.equal(sameTitleA.title, "同名作业");
  assert.equal(sameTitleB.title, "同名作业");
  assert.notEqual(identity(sameTitleA), identity(sameTitleB));

  // 4) 独立测验补全测验信息；与作业明确编号关联的项各自保留
  for (const [cid, id, unlock, lock] of [
    [202, 1302, at("2026-12-28", "00:00"), at("2027-01-04", "00:00")],
    [202, 1303, at("2027-04-20", "00:00"), at("2027-05-02", "00:00")],
    [202, 1304, at("2026-09-10", "00:00"), at("2026-09-21", "00:00")]
  ]) {
    const q = findPlanned(pack, "quiz", cid, id);
    assert.ok(q, `独立测验 ${cid}:${id} 应保留`);
    assert.equal(q.open, unlock);
    assert.equal(q.close, lock);
    assert.equal(q.quizType, "practice_quiz");
    assert.equal(q.assignment, null);
    assert.ok(q.sources.includes("quizzes"));
  }

  // 5) 未知类型、无课程、无日期、group 活动全部保留在 planned，而不是静默丢弃
  const wiki = findPlanned(pack, "wiki_page", 202, 801);
  assert.equal(wiki.type, "wiki_page");
  assert.ok(wiki.sources.includes("planner:sidebar") && wiki.sources.includes("planner:past"));
  const note = findPlanned(pack, "planner_note", null, 901);
  assert.equal(note.course, null);
  const groupEvent = findPlanned(pack, "calendar_event", null, 1002);
  assert.equal(groupEvent.contextType, "Group");
  assert.equal(groupEvent.groupId, 77);
  assert.ok(!pack.events.some(e => e.id === 1002), "无课程关联的小组活动不能塞进 feeds 的课程事件数组");
  const undated = findPlanned(pack, "future_unknown_type", 404, 1150);
  assert.equal(undated.date, null);
  const unknown = findPlanned(pack, "future_unknown_type", 404, 1101);
  assert.ok(unknown.sources.includes("planner:future"));

  // 6) 未收藏课程的公告、作业、测验与课程笔记都在结果里
  assert.ok(pack.notices.some(n => n.course === 404 && n.id === 2004));
  assert.ok(pack.assignments.some(a => a.course === 404 && a.id === 610));
  assert.ok(findPlanned(pack, "future_unknown_type", 404, 1101));

  // 7) 无截止时间作业保留，不能被时间窗排除
  const noDue = pack.assignments.find(a => a.id === 610);
  assert.ok(noDue);
  assert.equal(noDue.due, null);
  assert.ok(noDue.sources.includes("assignments"));

  // 8) 公告/日历/作业/测验交叉核对字段
  assert.ok(pack.notices.find(n => n.id === 2001).sources.includes("announcements"));
  assert.ok(pack.events.find(e => e.id === 1001).sources.includes("calendar_events"));
  assert.equal(pack.events.find(e => e.id === 1003).place, "线上");
  assert.ok(pack.assignments.find(a => a.id === 601).sources.includes("planner:sidebar"));
  assert.equal(pack.assignments.find(a => a.id === 605).state, "submitted");
  assert.ok(!pack.assignments.some(a => a.id === 612), "未发布作业不应进入结果");

  // 9) 缺交作业单独保留，不强行改写 assigns；606 的 marked_complete 必须保留
  const missing601 = pack.missingSubmissions.find(m => m.course === 101 && m.id === 601);
  assert.ok(missing601);
  assert.ok(missing601.sources.includes("users/self/missing_submissions") && missing601.sources.includes("assignments"));
  const missing606 = pack.missingSubmissions.find(m => m.course === 404 && m.id === 606);
  assert.equal(missing606.plannerOverride.markedComplete, true);
  assert.equal(missing606.missing, true);
  const missingOut = pack.missingSubmissions.find(m => m.course === 505 && m.id === 950);
  assert.ok(missingOut, "超出在读课程并集的缺交记录应保留在 missingSubmissions，不能静默丢弃");
  assert.ok(!pack.assignments.some(a => a.id === 950));
  assert.ok(pack.coverage.warnings.some(w => w.code === "supplemental-course-out-of-scope" && w.id === 950));

  // 10) 覆盖元数据：来源全部成功；核对各类补充项已进入清单
  assert.equal(pack.coverage.status, "complete");
  assert.equal(pack.coverage.complete, true);
  assert.equal(pack.coverage.queryComplete, true);
  assert.deepEqual(pack.coverage.gaps, []);
  assert.ok(parse(pack).rows.some(r => r.title === "个人计划笔记"));
  assert.deepEqual(pack.coverage.planner.unknownTypes, {
    future_unknown_type: 2,
    planner_note: 1,
    discussion_topic: 1,
    wiki_page: 1
  });
  assert.ok(parse(pack).rows.some(r => r.groupId && r.kind === "event"));
  assert.ok(parse(pack).rows.some(r => r.id === "cv-505-assignments-950" && r.missing));
  assert.deepEqual(pack.coverage.windows, {
    sidebarStart: SIDEBAR_START,
    futureStart: FUTURE_START,
    pastEnd: PAST_END,
    announcementFrom: "2026-12-02",
    announcementTo: "2027-01-02",
    calendarFrom: "2026-12-02",
    calendarTo: "2027-03-02"
  });
  assert.equal(pack.coverage.crossCheck.plannedLinkedToAssignments, 6);
  assert.equal(pack.coverage.crossCheck.plannedLinkedToQuizzes, 4);
  assert.equal(pack.coverage.crossCheck.plannedLinkedToNotices, 8);
  assert.equal(pack.coverage.crossCheck.plannedLinkedToEvents, 2);
  assert.equal(pack.coverage.crossCheck.noticesAddedFromPlanner, 1);
  assert.equal(pack.coverage.crossCheck.eventsAddedFromPlanner, 1);

  // 11) 仅执行只读 GET；输出可重放
  assertAllGet(mock.requests);
  // 校验确实按 Canvas 侧栏与「显示全部」的真实参数发出查询
  const plannerReqs = mock.requests.filter(r => r.path === "/api/v1/planner/items");
  const sidebarReq = plannerReqs.find(r => r.query.filter === "incomplete_items" && !r.query.end_date);
  assert.ok(sidebarReq, "应发出与侧栏一致的 planner 查询");
  assert.equal(sidebarReq.query.start_date, SIDEBAR_START);
  assert.equal(sidebarReq.query.order, "asc");
  const futureReq = plannerReqs.find(r => r.query.start_date === FUTURE_START && !r.query.filter && !r.query.end_date);
  assert.ok(futureReq, "应发出列表视图的未来窗口查询");
  assert.equal(futureReq.query.order, "asc");
  const pastReq = plannerReqs.find(r => r.query.end_date === PAST_END && !r.query.start_date);
  assert.ok(pastReq, "应发出列表视图的过去窗口查询");
  assert.equal(pastReq.query.order, "desc");
  const todoReq = mock.requests.find(r => r.path === "/api/v1/users/self/todo");
  assert.ok(todoReq && [].concat(todoReq.query["include[]"]).includes("ungraded_quizzes"));
  const missingReq = mock.requests.find(r => r.path === "/api/v1/users/self/missing_submissions");
  assert.ok(missingReq && [].concat(missingReq.query["include[]"]).includes("planner_overrides"));

  const replay = await readCanvasHttp({ token: TOKEN, canvasOrigin: mock.origin, now: NOW });
  assert.deepEqual(replay, pack, "同一输入重放应得到相同的编号、条数与字段");
  const parsed = parse(pack);
  assert.ok(parsed.rows.length > 0);
  assert.equal(parsed.rows.filter(r => r.title === "个人计划笔记").length, 1);
});

test("分页、跨窗口去重与重放：小页容量下读完所有页且不重复", async t => {
  const fixture = buildFixture();
  // 为分页场景补充多条个人 Todo（含测验、无截止作业、外部课程）
  const a601 = fixture.assignments.find(a => a.id === 601);
  const a602 = fixture.assignments.find(a => a.id === 602);
  const a603 = fixture.assignments.find(a => a.id === 603);
  const a610 = fixture.assignments.find(a => a.id === 610);
  const quiz3001 = fixture.quizzesByCourse[101][0];
  const makeTodoAssignment = (a, extra = {}) => ({
    type: "submitting",
    assignment: { ...fixture.assignmentApiJson(a), ...extra },
    course_id: a.course,
    context_type: "course",
    context_name: COURSE_NAMES[a.course],
    html_url: `/courses/${a.course}/assignments/${a.id}#submit`
  });
  fixture.todoItems = [
    makeTodoAssignment(a601),
    makeTodoAssignment(a602),
    makeTodoAssignment(a610),
    {
      type: "submitting",
      quiz: {
        id: quiz3001.id,
        title: quiz3001.title,
        due_at: quiz3001.due,
        unlock_at: quiz3001.unlock,
        lock_at: quiz3001.lock,
        quiz_type: quiz3001.quizType,
        points_possible: 5
      },
      course_id: 101,
      context_type: "course",
      context_name: COURSE_NAMES[101],
      html_url: "/courses/101/quizzes/3001"
    },
    makeTodoAssignment(a603),
    {
      type: "submitting",
      assignment: {
        id: 951,
        name: "外部课程待办",
        course_id: 505,
        due_at: at("2026-12-30", "23:59"),
        created_at: at("2026-12-01", "08:00"),
        points_possible: 5,
        submission_types: ["online_upload"],
        is_quiz_assignment: false
      },
      course_id: 505,
      context_type: "course",
      context_name: COURSE_NAMES[505],
      html_url: "/courses/505/assignments/951#submit"
    },
    // 模拟接口翻页/缓存导致的重复记录：应按 (todoType, 类型, 课程, 编号) 合并
    makeTodoAssignment(a601)
  ];
  // 缺交作业也有重复行：应按 (课程, 编号) 合并
  fixture.missingSubmissions.push({ ...fixture.assignmentApiJson(a601) });

  const mock = await startMockCanvas(t, fixture, { maxPageSize: 2 });
  const pack = await readCanvasHttp({ token: TOKEN, canvasOrigin: mock.origin, now: NOW });

  assert.deepEqual(pack.errors, []);
  // 所有 planner 项都读到且只出现一次（跨 sidebar/future/past 窗口重叠）
  assert.equal(pack.planned.length, fixture.plannerItems.length);
  const plannedIds = pack.planned.map(p => `${p.type}:${p.course}:${p.id}`);
  assert.equal(new Set(plannedIds).size, plannedIds.length);
  for (const raw of fixture.plannerItems) {
    assert.ok(findPlanned(pack, raw.plannable_type, raw.course_id ?? null, raw.plannable_id), `分页后仍应读到 ${identity(raw)}`);
  }
  // 所有 Todo 页读到（6 条），含 quiz 与外部课程条目
  assert.equal(pack.todo.length, 6);
  const todoIds = pack.todo.map(identity);
  assert.equal(new Set(todoIds).size, 6);
  assert.equal(pack.coverage.sources.find(s => s.id === "todo").count, 7, "原始返回 7 行，合并后 6 条");
  assert.ok(todoIds.includes("quiz:101:3001"));
  assert.ok(todoIds.includes("assignment:505:951"));
  const todo610 = pack.todo.find(x => x.id === 610);
  assert.ok(todo610 && todo610.due === null, "无截止时间的 Todo 也应保留");
  // 缺交作业分页 4 条
  assert.equal(pack.missingSubmissions.length, 4);
  assert.equal(pack.coverage.sources.find(s => s.id === "missing_submissions").count, 5, "原始返回 5 行，合并后 4 条");
  // 分页元数据：三个 planner 窗口都跨页且条数与总数一致
  for (const id of ["planner:sidebar", "planner:future", "planner:past"]) {
    const src = pack.coverage.sources.find(s => s.id === id);
    assert.ok(src, `缺少来源统计 ${id}`);
    assert.equal(src.status, "ok");
    assert.ok(src.pages > 1, `${id} 应跨多页读取`);
    assert.ok(src.totalItems >= src.count && src.count > 0);
  }
  // 确实请求过 page=2 的分页地址
  assert.ok(mock.requests.some(r => r.path === "/api/v1/planner/items" && r.query.page === "2"));
  assert.ok(mock.requests.some(r => r.path === "/api/v1/users/self/todo" && r.query.page === "2"));
  assert.ok(mock.requests.some(r => r.path === "/api/v1/users/self/missing_submissions" && r.query.page === "2"));
  assert.ok(mock.requests.some(r => r.path === "/api/v1/courses/101/assignments" && r.query.page === "2"));
  assert.ok(mock.requests.some(r => r.path === "/api/v1/announcements" && r.query.page === "2"));
  assert.ok(mock.requests.some(r => r.path === "/api/v1/courses/202/quizzes" && r.query.page === "2"));
  assertAllGet(mock.requests);

  const replay = await readCanvasHttp({ token: TOKEN, canvasOrigin: mock.origin, now: NOW });
  assert.deepEqual(replay, pack, "分页结果重放应稳定一致");
  assert.doesNotThrow(() => parse(pack));
});

test("分页不完整、必需要来源失败时拒绝整包并保护旧数据；补充来源失败只记录缺口", async t => {
  const fixture = buildFixture();

  // 1) 必需要来源失败：未来窗口 500 -> errors 非空、coverage failed、feeds.parse 拒收
  {
    const mock = await startMockCanvas(t, fixture, {
      fail: info => (info.path === "/api/v1/planner/items" && info.query.start_date === FUTURE_START && !info.query.end_date ? 500 : null)
    });
    const pack = await readCanvasHttp({ token: TOKEN, canvasOrigin: mock.origin, now: NOW });
    assert.ok(pack.errors.includes("学习计划（未来）"), `errors 应标明失败来源，实际：${JSON.stringify(pack.errors)}`);
    assert.equal(pack.coverage.status, "failed");
    assert.equal(pack.coverage.complete, false);
    assert.ok(pack.coverage.gaps.some(g => g.id === "planner:future" && g.required === true));
    assert.throws(() => parse(pack), /Canvas 未完整返回/);
    assertAllGet(mock.requests);
  }

  // 2) 分页缺页：X-Total-Items 与已读条数不一致 -> 判定为结构/分页异常，不能静默当完整
  {
    const mock = await startMockCanvas(t, fixture, {
      maxPageSize: 2,
      omitNextLink: info => info.path === "/api/v1/planner/items" && info.query.end_date === PAST_END && !info.query.start_date && info.page === 1
    });
    const pack = await readCanvasHttp({ token: TOKEN, canvasOrigin: mock.origin, now: NOW });
    assert.ok(pack.errors.includes("学习计划（过去）"));
    assert.ok(pack.coverage.gaps.some(g => g.id === "planner:past" && /分页|总数/.test(g.reason)));
    assert.equal(pack.coverage.status, "failed");
    assert.throws(() => parse(pack), /Canvas 未完整返回/);
  }

  // 3) 补充来源失败：不拒收整包，但 coverage 明确 partial + gaps，不声称全量成功
  {
    const mock = await startMockCanvas(t, fixture, {
      fail: info => {
        if (info.path === "/api/v1/users/self/todo") return 500;
        if (info.path === "/api/v1/users/self/missing_submissions") return 404;
        return null;
      }
    });
    const pack = await readCanvasHttp({ token: TOKEN, canvasOrigin: mock.origin, now: NOW });
    assert.deepEqual(pack.errors, [], "补充来源失败不应放进 errors 导致整包被拒和跳过 AI 好课");
    assert.equal(pack.coverage.queryComplete, false);
    assert.equal(pack.coverage.complete, false);
    assert.equal(pack.coverage.status, "partial");
    const gapIds = pack.coverage.gaps.map(g => g.id).sort();
    assert.deepEqual(gapIds, ["missing_submissions", "todo"]);
    assert.ok(pack.coverage.gaps.every(g => g.required === false));
    assert.equal(pack.todo.length, 0);
    assert.equal(pack.missingSubmissions.length, 0);
    assert.ok(!parse(pack).rows.some(r => r.missing));
    assert.doesNotThrow(() => parse(pack), "基础快照仍可解析保存");
    // 侧栏可见项依旧由 planner 完整覆盖
    assert.deepEqual(sidebarFromPack(pack), expectedSidebar(fixture));
    assertAllGet(mock.requests);
  }

  // 4) 补充来源上出现 401 仍按认证过期处理，不能吞成普通缺口
  {
    const mock = await startMockCanvas(t, fixture, {
      fail: info => (info.path === "/api/v1/users/self/todo" ? 401 : null)
    });
    await assert.rejects(
      () => readCanvasHttp({ token: TOKEN, canvasOrigin: mock.origin, now: NOW }),
      err => err.code === STATUS.AUTH_EXPIRED
    );
  }

  // 5) 旧公告正文回填失败：保留标题/日期/来源并记录补充缺口，不推翻已读到的待办
  {
    const mock = await startMockCanvas(t, fixture, {
      fail: info => (info.path === "/api/v1/courses/202/discussion_topics/2202" ? 500 : null)
    });
    const pack = await readCanvasHttp({ token: TOKEN, canvasOrigin: mock.origin, now: NOW });
    assert.deepEqual(pack.errors, []);
    assert.equal(pack.coverage.status, "partial");
    assert.deepEqual(pack.coverage.gaps.map(g => g.id), ["announcement_details"]);
    const oldNotice = pack.notices.find(n => n.id === 2202 && n.course === 202);
    assert.ok(oldNotice && oldNotice.title === "一个月前的旧公告");
    assert.equal(oldNotice.text, "", "正文回填失败时不应伪造正文");
    assert.ok(oldNotice.sources.includes("planner:past"));
    assert.ok(!oldNotice.sources.includes("announcement_details"));
    assert.doesNotThrow(() => parse(pack));
  }

  // 6) 补充来源 403 视为该来源权限缺口，不误报整把令牌过期；401 才是认证过期
  {
    const mock = await startMockCanvas(t, fixture, {
      fail: info => {
        if (info.path === "/api/v1/users/self/todo") return 403;
        if (info.path === "/api/v1/users/self/missing_submissions") return 403;
        return null;
      }
    });
    const pack = await readCanvasHttp({ token: TOKEN, canvasOrigin: mock.origin, now: NOW });
    assert.deepEqual(pack.errors, []);
    assert.equal(pack.coverage.status, "partial");
    assert.deepEqual(pack.coverage.gaps.map(g => g.id).sort(), ["missing_submissions", "todo"]);
    assert.ok(pack.coverage.gaps.every(g => g.required === false && g.status === "error"));
    assert.ok(pack.coverage.gaps.every(g => /HTTP 403/.test(g.reason)));
    assert.deepEqual(sidebarFromPack(pack), expectedSidebar(fixture));
  }
});

test("无课程/无编号的已知类型 planner 项进入 plannedUnmapped 并计入明确缺口；结构异常项不崩溃", async t => {
  const fixture = buildFixture();
  fixture.plannerItems.push(
    {
      context_type: "Course",
      course_id: 505,
      group_id: null,
      planner_override: null,
      submissions: { submitted: false },
      plannable_id: 700,
      plannable_type: "assignment",
      plannable: { id: 700, title: "外部课程作业", course_id: 505, due_at: at("2027-01-07", "23:59"), created_at: at("2026-12-01", "08:00") },
      plannable_date: at("2027-01-07", "23:59"),
      html_url: "/courses/505/assignments/700",
      context_name: COURSE_NAMES[505],
      new_activity: false
    },
    {
      context_type: "Course",
      course_id: 101,
      group_id: null,
      planner_override: null,
      submissions: { submitted: false },
      plannable_id: null,
      plannable_type: "assignment",
      plannable: { title: "缺少编号的作业", course_id: 101, due_at: at("2027-01-09", "23:59") },
      plannable_date: at("2027-01-09", "23:59"),
      html_url: null,
      context_name: COURSE_NAMES[101],
      new_activity: false
    },
    {
      context_type: "Course",
      course_id: 404,
      group_id: null,
      planner_override: null,
      submissions: false,
      plannable_id: 1500,
      plannable_type: "mystery_type_without_payload",
      plannable: null,
      plannable_date: at("2027-01-10", "09:00"),
      html_url: null,
      context_name: COURSE_NAMES[404],
      new_activity: false
    }
  );
  const mock = await startMockCanvas(t, fixture);
  const pack = await readCanvasHttp({ token: TOKEN, canvasOrigin: mock.origin, now: NOW });

  const outOfScope = pack.plannedUnmapped.find(p => p.id === 700);
  assert.ok(outOfScope, "课程不在本次读取范围的作业应保留在 plannedUnmapped");
  assert.equal(outOfScope.unmappedReason, "course-out-of-scope");
  assert.ok(!pack.planned.some(p => p.id === 700), "不能把不可解析项放进 planned 导致 feeds.parse 拒收");
  const noId = pack.plannedUnmapped.find(p => p.title === "缺少编号的作业");
  assert.ok(noId);
  assert.equal(noId.unmappedReason, "id-missing");

  const mystery = findPlanned(pack, "mystery_type_without_payload", 404, 1500);
  assert.ok(mystery, "未知类型即使 plannable 缺失也必须保留");
  assert.equal(mystery.title, "");

  assert.equal(pack.coverage.complete, false);
  assert.equal(pack.coverage.status, "partial");
  // A1 无路径无编号的两次命中都需核实，不能按标题日期猜成同一条。
  assert.equal(pack.coverage.unmappedPlanned.count, 3);
  assert.equal(new Set(pack.plannedUnmapped.filter(p => p.identityUncertain).map(p => p.occurrence)).size, 2);
  assert.equal(pack.coverage.unmappedPlanned.reasons["course-out-of-scope"], 1);
  assert.equal(pack.coverage.unmappedPlanned.reasons["id-missing"], 2);
  assert.equal(parse(pack).rows.filter(r => r.unmappedReason).length, 3);
  assert.ok(pack.errors.length === 0, "数据缺口不是来源失败，不应触发票据/整包拒收");
  assert.doesNotThrow(() => parse(pack), "不可解析项不得让 feeds.parse 崩溃");
  assert.ok(parse(pack).rows.some(r => r.title === "外部课程作业"));
});

test("关联作业的测验：只在明确 assignment 编号时与作业/个人 Todo/缺交记录互相标注", async t => {
  const fixture = buildFixture();
  const a620 = { id: 620, course: 202, name: "章节测验（关联作业）", due: at("2026-12-30", "23:59"), state: "unsubmitted" };
  fixture.assignments.push(a620);
  fixture.assignmentsByCourse[202].push(a620);
  fixture.plannerItems.push({
    context_type: "Course",
    course_id: 202,
    group_id: null,
    planner_override: null,
    submissions: false,
    plannable_id: 3201,
    plannable_type: "quiz",
    plannable: {
      id: 3201,
      title: "章节测验（关联作业）",
      course_id: 202,
      assignment_id: 620,
      due_at: at("2026-12-30", "23:59"),
      created_at: at("2026-12-01", "08:00")
    },
    plannable_date: at("2026-12-30", "23:59"),
    html_url: "/courses/202/quizzes/3201",
    context_name: COURSE_NAMES[202],
    new_activity: false
  });
  fixture.todoItems.push({
    type: "submitting",
    assignment: fixture.assignmentApiJson(a620),
    course_id: 202,
    context_type: "course",
    context_name: COURSE_NAMES[202],
    html_url: "/courses/202/assignments/620#submit"
  });
  fixture.missingSubmissions.push(fixture.assignmentApiJson(a620));

  const mock = await startMockCanvas(t, fixture);
  const pack = await readCanvasHttp({ token: TOKEN, canvasOrigin: mock.origin, now: NOW });

  const quiz = findPlanned(pack, "quiz", 202, 3201);
  assert.ok(quiz);
  assert.equal(quiz.assignment, 620, "必须保留明确的作业关联编号，不能猜");
  for (const source of ["assignments", "users/self/todo", "users/self/missing_submissions", "planner:sidebar", "planner:past"]) {
    assert.ok(quiz.sources.includes(source), `关联测验应标注来源 ${source}`);
  }

  const todo = pack.todo.find(x => x.id === 620 && x.type === "assignment");
  assert.ok(todo);
  for (const source of ["users/self/todo", "assignments", "users/self/missing_submissions", "planner:sidebar", "planner:past"]) {
    assert.ok(todo.sources.includes(source), `关联 Todo 应标注来源 ${source}`);
  }
  const missing = pack.missingSubmissions.find(x => x.id === 620 && x.course === 202);
  assert.ok(missing);
  for (const source of ["users/self/missing_submissions", "assignments", "users/self/todo", "planner:sidebar", "planner:past"]) {
    assert.ok(missing.sources.includes(source), `关联缺交记录应标注来源 ${source}`);
  }
  const assignment = pack.assignments.find(x => x.id === 620);
  assert.ok(assignment);
  for (const source of ["assignments", "users/self/todo", "users/self/missing_submissions", "planner:sidebar", "planner:past"]) {
    assert.ok(assignment.sources.includes(source), `关联作业应标注来源 ${source}`);
  }

  // 当前 feeds 通过 assignment 关联编号把测验与作业行去重为同一行
  const rows = parse(pack).rows;
  assert.equal(rows.filter(r => r.id === "cv-202-assignments-620").length, 1);
  assert.equal(pack.errors.length, 0);
  assert.equal(pack.coverage.status, "complete");
  assertAllGet(mock.requests);
});

test("与 syncOnce 接线，必需来源失败保护快照，补充来源失败按通道保留并报告部分成功", async t => {
  const dir = makeTemp(t);
  const stateDir = path.join(dir, "state");
  const packsDir = path.join(dir, "packs");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(packsDir, { recursive: true });
  const fixture = buildFixture();
  const mock = await startMockCanvas(t, fixture);
  const savePack = (key, pack) => {
    fs.writeFileSync(path.join(packsDir, key + ".json"), JSON.stringify(pack), "utf8");
  };
  const build = args => ({ stub: true, keys: args.savedPacks.map(p => p.key) });
  const common = {
    stateDir,
    loadDotEnv: false,
    env: {},
    credentials: { canvasToken: TOKEN },
    outputDir: packsDir,
    skipLearning: true,
    savePack,
    build,
    canvasReader: opts => readCanvasHttp({ ...opts, token: TOKEN, canvasOrigin: mock.origin, now: NOW })
  };

  // 1) 健康采集：写入带 coverage 的 canvas.json
  const r1 = await syncOnce(common);
  assert.equal(r1.ok, true);
  assert.equal(r1.canvas.saved, true);
  assert.equal(r1.canvas.errorCount, 0);
  assert.ok(fs.existsSync(path.join(packsDir, "canvas.json")));
  const saved1 = JSON.parse(fs.readFileSync(path.join(packsDir, "canvas.json"), "utf8"));
  assert.equal(saved1.coverage.status, "complete");
  assert.equal(saved1.coverage.complete, true);
  assert.equal(saved1.todo.length, 1);
  assert.ok(saved1.planned.some(p => p.type === "wiki_page" && p.id === 801));
  assert.ok(saved1.missingSubmissions.length === 4);
  const baseline = fs.readFileSync(path.join(packsDir, "canvas.json"), "utf8");

  // 2) 必需要来源失败：不落盘、旧快照字节级保留（sync 跳过 AI 好课）
  mock.state.fail = info => (info.path === "/api/v1/planner/items" && info.query.filter === "incomplete_items" ? 500 : null);
  const r2 = await syncOnce(common);
  assert.equal(r2.ok, false);
  assert.equal(r2.canvas.saved, false);
  assert.equal(r2.canvas.status, STATUS.NETWORK_ERROR);
  assert.equal(r2.learning.status, "skipped");
  assert.equal(r2.learning.savedCount, 0);
  assert.deepEqual(r2.learning.courses, []);
  assert.equal(r2.learning.reason, "Canvas 未完成，已跳过 AI 好课读取并保留旧数据。");
  assert.equal(fs.readFileSync(path.join(packsDir, "canvas.json"), "utf8"), baseline, "失败时旧快照必须原样保留");

  // 3) 补充来源失败：采集层明确 coverage.partial 且仍可保存；同步摘要和旧记录同时可见
  mock.state.fail = info => (info.path === "/api/v1/users/self/todo" || info.path === "/api/v1/users/self/missing_submissions" ? 500 : null);
  const r3 = await syncOnce(common);
  assert.equal(r3.canvas.saved, true);
  const saved3 = JSON.parse(fs.readFileSync(path.join(packsDir, "canvas.json"), "utf8"));
  assert.equal(saved3.coverage.status, "partial");
  assert.equal(saved3.coverage.complete, false);
  assert.deepEqual(saved3.coverage.gaps.map(g => g.id).sort(), ["missing_submissions", "todo"]);
  assert.deepEqual(saved3.todo, saved1.todo);
  assert.deepEqual(saved3.missingSubmissions, saved1.missingSubmissions);
  assert.equal(r3.status, STATUS.PARTIAL);
  assert.equal(r3.canvas.errorCount, 0);
  assert.equal(r3.canvas.coverage.gapCount, 2);
  assert.equal(r3.canvas.coverage.status, "partial");
});
