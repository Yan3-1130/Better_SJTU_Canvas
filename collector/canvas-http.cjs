"use strict";
// Zero-browser, pure-HTTP read-only SJTU Canvas REST API client.
// Authenticates via user-configured Canvas Personal Access Token (Authorization: Bearer <token>).
//
// SYNC-001-A coverage contract (incremental; existing fields kept compatible with app/feeds.js):
//   - Existing fields: provider, time, from, to, courses, assignments, notices, events, planned, errors.
//   - `errors` ONLY contains failures of required sources. app/feeds.js and sync.cjs treat non-empty
//     `errors` as an incomplete Canvas read (protect the previous snapshot, skip AI 好课). A failed
//     supplemental source (users/self/todo, users/self/missing_submissions, or read-only old
//     announcement detail enrichment) is NOT put in `errors`; it is recorded in `coverage.gaps`
//     with `required: false` and makes `coverage.complete=false`.
//   - Keep assignments/quizzes with missing course/id/title in plannedUnmapped.
//     Both planned arrays are displayed by feeds.js.
//   - `todo` keeps normalized users/self/todo records (including quizzes, checkpoints, and records
//     outside the active course union). `missingSubmissions` keeps normalized missing submissions.
//   - Every record carries `sources` (which endpoint / planner window / cross-check observed it).
//   - Coverage describes source reads. The sync layer adds actual parser counts.
//
// Read-only: only GET requests are issued. Planner override / ignore / submit endpoints are never called.
// All times are interpreted/displayed in Beijing time by callers; this module keeps original ISO values.

const { STATUS, SyncError, classifyError } = require("./session.cjs");

const CANVAS_ORIGIN = "https://oc.sjtu.edu.cn";
const SIDEBAR_LOOKBACK_DAYS = 14;
const MAX_TEXT = 5500;
const KNOWN_FEED_PLANNER_TYPES = new Set(["assignment", "quiz", "announcement", "calendar_event"]);

function plain(html) {
  // Keep text only. Strip tags and avoid copying signed links or images into notices.
  return String(html || "")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<(?:br|hr|\/p|\/div|\/tr|\/li|\/h\d)\b[^>]*>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(?:nbsp|ensp|emsp);/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/https?:\/\/[^\s<>]+/gi, "[链接见原文]")
    .replace(/[^\S\n]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim()
    .slice(0, MAX_TEXT);
}

function beijingYmd(nowMs, offsetDays = 0) {
  return new Date(nowMs + 28800000 + offsetDays * 86400000).toISOString().slice(0, 10);
}

function beijingDayStartIso(nowMs, offsetDays = 0) {
  return new Date(Date.parse(beijingYmd(nowMs, offsetDays) + "T00:00:00+08:00")).toISOString();
}

function safeId(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

// Preserve a source id even when it is not a positive integer (unknown/future record shapes).
function sourceId(value) {
  const n = safeId(value);
  if (n != null) return n;
  if (value == null) return null;
  const s = String(value).trim();
  return s ? s.slice(0, 128) : null;
}

function courseFromContext(code) {
  const m = /^course_(\d+)$/.exec(String(code || ""));
  return m ? safeId(m[1]) : null;
}

function isoOrNull(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const s = value.trim();
  // Same shapes app/feeds.js dateParts accepts. Invalid values become unknown (null), not a crash.
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(s)) return null;
  return Number.isFinite(Date.parse(s)) ? s : null;
}

// Keep only a same-origin Canvas path; strip query strings so signed/temporary query parameters are not persisted.
function safeCanvasPath(raw, origin) {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return null;
  let pathname = null;
  if (/^\/(?!\/)/.test(s)) {
    try {
      pathname = new URL(s, origin).pathname;
    } catch {
      return null;
    }
  } else {
    try {
      const u = new URL(s);
      if (u.origin === origin || u.origin === CANVAS_ORIGIN) pathname = u.pathname;
    } catch {
      return null;
    }
  }
  return pathname && pathname.startsWith("/") ? pathname.slice(0, 300) : null;
}

function queryString(params) {
  const usp = new URLSearchParams();
  for (const [key, value] of Object.entries(params || {})) {
    if (Array.isArray(value)) for (const item of value) usp.append(key, String(item));
    else if (value != null) usp.append(key, String(value));
  }
  return usp.toString();
}

function addSources(record, labels) {
  if (!record || !Array.isArray(record.sources)) return;
  for (const label of labels) {
    if (label && !record.sources.includes(label)) record.sources.push(label);
  }
}

function isAuthExpired(err) {
  return err instanceof SyncError && err.code === STATUS.AUTH_EXPIRED;
}

// Supplemental endpoints (personal Todo / missing submissions / old announcement details) are opt-in
// extras. A 401/redirect means the token is really expired and must stop the run; a 403 on one
// supplemental endpoint is recorded as that source's coverage gap instead of declaring the whole
// token expired (required sources still use the strict behavior above).
function supplementalAuthFatal(err) {
  return isAuthExpired(err) && !/HTTP 403/i.test(String(err.message || ""));
}

async function fetchCanvasJson(urlHref, token, options = {}) {
  const fetchImpl = options.fetch || globalThis.fetch;
  const timeoutMs = options.timeoutMs || 15000;
  let res;
  try {
    res = await fetchImpl(urlHref, {
      method: "GET",
      headers: {
        Authorization: "Bearer " + token,
        Accept: "application/json"
      },
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (err) {
    const classified = classifyError(err, STATUS.NETWORK_ERROR);
    throw new SyncError(classified.code, "连接交大 Canvas 接口失败或超时，已保留已有数据。", classified.detail, err);
  }

  if (res.status >= 300 && res.status < 400) {
    throw new SyncError(STATUS.AUTH_EXPIRED, "Canvas 访问令牌已失效或被重定向至登录页，请更新官方访问令牌。");
  }
  if (res.status === 401 || res.status === 403) {
    throw new SyncError(STATUS.AUTH_EXPIRED, `Canvas 访问令牌无效或已过期（HTTP ${res.status}），请重新生成并更新。`);
  }
  if (res.status >= 500 || res.status === 429 || res.status === 408) {
    throw new SyncError(STATUS.NETWORK_ERROR, `交大 Canvas 服务暂不可用（HTTP ${res.status}），已保留已有数据。`);
  }
  if (!res.ok) {
    throw new SyncError(STATUS.LAYOUT_CHANGED, `Canvas 接口返回异常状态（HTTP ${res.status}）。`);
  }

  const text = await res.text();
  const cleaned = text.replace(/^\s*while\(1\);\s*/, "");
  let payload;
  try {
    payload = JSON.parse(cleaned);
  } catch {
    throw new SyncError(STATUS.LAYOUT_CHANGED, "Canvas 接口未返回有效 JSON，可能是站点维护或接口结构变化。");
  }
  return { payload, headers: res.headers, status: res.status };
}

// Follows Canvas Link rel=next pagination. Returns rows plus pagination metadata.
// Detects repeated next URLs (loops) and, when validateTotal is requested, a mismatch between the
// first page's X-Total-Items header and the number of rows actually read (missing/truncated pages).
async function fetchCanvasListMeta(apiPath, token, options = {}) {
  const origin = options.canvasOrigin || CANVAS_ORIGIN;
  const maxPages = Number.isSafeInteger(options.maxPages) && options.maxPages > 0 ? options.maxPages : 15;
  const first = new URL("/api/v1/" + apiPath.replace(/^\/+/, ""), origin);
  if (!first.searchParams.has("per_page")) first.searchParams.set("per_page", "100");
  const rows = [];
  const seen = new Set([first.href]);
  let url = first;
  let pages = 0;
  let totalItems = null;

  for (let i = 0; i < maxPages; i++) {
    const { payload, headers } = await fetchCanvasJson(url.href, token, options);
    pages += 1;
    if (pages === 1) {
      const rawTotal = headers && typeof headers.get === "function" ? headers.get("x-total-items") : null;
      if (rawTotal != null && /^\d+$/.test(String(rawTotal).trim())) totalItems = Number(String(rawTotal).trim());
    }
    if (!Array.isArray(payload)) {
      throw new SyncError(STATUS.LAYOUT_CHANGED, "Canvas 列表接口返回格式异常（非数组响应）。");
    }
    rows.push(...payload);
    const link = (headers && typeof headers.get === "function" && headers.get("link")) || "";
    const next = String(link).match(/<([^>]+)>;\s*rel="?next"?/i);
    if (!next) {
      if (options.validateTotal === true && totalItems != null && totalItems !== rows.length) {
        throw new SyncError(
          STATUS.LAYOUT_CHANGED,
          `Canvas 分页数量不完整（响应声明 ${totalItems} 条，实际读到 ${rows.length} 条），已停止本次读取。`
        );
      }
      return { rows, pages, totalItems };
    }
    let nextUrl;
    try {
      nextUrl = new URL(next[1], origin);
    } catch {
      throw new SyncError(STATUS.LAYOUT_CHANGED, "Canvas 分页地址异常，已停止本次读取。");
    }
    if (nextUrl.origin !== origin || nextUrl.pathname !== first.pathname || nextUrl.username || nextUrl.password) {
      throw new SyncError(STATUS.LAYOUT_CHANGED, "Canvas 分页地址异常，已停止本次读取。");
    }
    if (seen.has(nextUrl.href)) {
      throw new SyncError(STATUS.LAYOUT_CHANGED, "Canvas 分页地址出现循环，已停止本次读取。");
    }
    seen.add(nextUrl.href);
    url = nextUrl;
  }
  throw new SyncError(STATUS.LAYOUT_CHANGED, "Canvas 分页超过安全上限，已停止本次读取。");
}

async function fetchCanvasList(apiPath, token, options = {}) {
  return (await fetchCanvasListMeta(apiPath, token, options)).rows;
}

async function verifyCanvasToken(options = {}) {
  const token = String(options.token || "").trim();
  if (!token) {
    throw new SyncError(STATUS.CONFIG_MISSING, "尚未配置 Canvas 个人访问令牌（SJTU_CANVAS_TOKEN）。");
  }
  const origin = options.canvasOrigin || CANVAS_ORIGIN;
  const { payload } = await fetchCanvasJson(new URL("/api/v1/users/self", origin).href, token, options);
  if (!payload || typeof payload !== "object" || !Number.isSafeInteger(Number(payload.id))) {
    throw new SyncError(STATUS.LAYOUT_CHANGED, "Canvas 用户接口返回格式异常。");
  }
  return { ok: true, userId: Number(payload.id) };
}

// ---------- Normalizers (selected fields only; never persist tokens / ignore URLs / raw payloads) ----------

function explicitlyCancelled(x) {
  return x.cancelled === true || x.canceled === true || ["deleted","cancelled","canceled"].includes(x.workflow_state);
}

function normalizeAssignment(x, courseId) {
  const types = Array.isArray(x.submission_types) ? x.submission_types : [];
  const sub = x.submission && typeof x.submission === "object" ? x.submission : {};
  const state = sub.excused
    ? "exempt"
    : (sub.submitted_at || ["submitted", "pending_review"].includes(sub.workflow_state))
      ? "submitted"
      : sub.workflow_state === "unsubmitted"
        ? "unsubmitted"
        : "unknown";
  return {
    id: x.id,
    course: courseId,
    cancelled: explicitlyCancelled(x),
    title: plain(x.name),
    due: x.due_at || null,
    open: x.unlock_at || null,
    close: x.lock_at || null,
    created: x.created_at,
    quiz: !!x.is_quiz_assignment,
    types,
    state,
    text: x.locked_for_user ? "" : plain(x.description),
    locked: !!x.locked_for_user,
    points: x.points_possible ?? null,
    sources: ["assignments"]
  };
}

function normalizeNotice(x, courseId) {
  const published = x.posted_at || x.delayed_post_at || x.created_at;
  return {
    course: courseId,
    id: x.id,
    title: plain(x.title),
    date: published,
    text: plain(x.message),
    updated: x.updated_at,
    read: x.read_state === "read",
    attachments: (x.attachments || []).length,
    images: (x.message?.match(/<img\b/gi) || []).length,
    sources: ["announcements"]
  };
}

function normalizeEvent(x, courseId) {
  return {
    course: courseId,
    id: x.id,
    title: plain(x.title),
    cancelled: explicitlyCancelled(x),
    date: x.start_at,
    end: x.end_at,
    allDay: !!x.all_day,
    place: plain(x.location_name),
    sources: ["calendar_events"]
  };
}

function normalizePlannerEntry(raw, sourceLabel, origin) {
  if (!raw || typeof raw !== "object") return null;
  const p = raw.plannable && typeof raw.plannable === "object" ? raw.plannable : {};
  const rawType =
    typeof raw.plannable_type === "string" && raw.plannable_type.trim() ? raw.plannable_type.trim() : "unknown";
  const course =
    safeId(raw.course_id) ?? safeId(p.course_id) ?? courseFromContext(raw.context_code) ?? courseFromContext(raw.contextCode);
  const id = sourceId(raw.plannable_id != null ? raw.plannable_id : p.id);
  const override = raw.planner_override && typeof raw.planner_override === "object" ? raw.planner_override : null;
  const markedComplete = !!(override && override.marked_complete === true);
  const dismissed = !!(override && override.dismissed === true);
  const sub = raw.submissions && typeof raw.submissions === "object" ? raw.submissions : null;
  const submitted = sub && typeof sub.submitted === "boolean" ? sub.submitted : null;
  const date = isoOrNull(raw.plannable_date);
  const entry = {
    course,
    id,
    type: rawType,
    cancelled: explicitlyCancelled(p),
    title: plain(p.title != null ? p.title : p.name),
    // Preserve old semantics: only an explicitly linked assignment id (used by quiz/sub-assignment items).
    assignment: safeId(p.assignment_id),
    due: isoOrNull(p.due_at),
    open: isoOrNull(p.unlock_at),
    close: isoOrNull(p.lock_at),
    date,
    submitted,
    markedComplete,
    dismissed,
    completed: markedComplete || submitted === true,
    created: isoOrNull(p.created_at),
    points: Number.isFinite(p.points_possible) ? p.points_possible : null,
    htmlUrl: safeCanvasPath(raw.html_url, origin),
    contextType: typeof raw.context_type === "string" ? raw.context_type.slice(0, 40) : null,
    contextId: sourceId(raw.context_id ?? raw.context_code),
    contextName: raw.context_name ? plain(raw.context_name).slice(0, 160) || null : null,
    groupId: safeId(raw.group_id) ?? safeId(p.group_id),
    newActivity: raw.new_activity === true,
    sources: [sourceLabel]
  };
  return { entry, rawType };
}

function plannerKey(entry) {
  return canvasIdentity(entry);
}

function mergePlannerEntry(target, incoming) {
  addSources(target, incoming.sources);
  if (!target.title && incoming.title) target.title = incoming.title;
  if (target.assignment == null && incoming.assignment != null) target.assignment = incoming.assignment;
  for (const key of ["due", "open", "close", "date", "created", "htmlUrl", "contextType", "contextName", "groupId", "points"]) {
    if (target[key] == null && incoming[key] != null) target[key] = incoming[key];
  }
  if (incoming.submitted === true) target.submitted = true;
  else if (target.submitted == null && incoming.submitted != null) target.submitted = incoming.submitted;
  target.cancelled ||= incoming.cancelled;
  target.markedComplete = target.markedComplete || incoming.markedComplete;
  target.dismissed = target.dismissed || incoming.dismissed;
  target.newActivity = target.newActivity || incoming.newActivity;
  target.completed = target.markedComplete || target.submitted === true;
  return target;
}

function comparePlannerEntries(a, b) {
  const ad = a.date != null && Number.isFinite(Date.parse(a.date)) ? Date.parse(a.date) : Number.POSITIVE_INFINITY;
  const bd = b.date != null && Number.isFinite(Date.parse(b.date)) ? Date.parse(b.date) : Number.POSITIVE_INFINITY;
  if (ad !== bd) return ad - bd;
  if (a.type !== b.type) return a.type < b.type ? -1 : 1;
  const ac = a.course ?? -1;
  const bc = b.course ?? -1;
  if (ac !== bc) return ac - bc;
  const as = String(a.id ?? "");
  const bs = String(b.id ?? "");
  return as < bs ? -1 : as > bs ? 1 : 0;
}

function normalizeTodoItem(raw, origin) {
  if (!raw || typeof raw !== "object") return null;
  const quizObj = raw.quiz && typeof raw.quiz === "object" ? raw.quiz : null;
  const assignObj = raw.assignment && typeof raw.assignment === "object" ? raw.assignment : null;
  const payload = quizObj || assignObj || {};
  const isCheckpoint = !!(assignObj && (raw.parent_assignment_id != null || raw.checkpoint_label != null));
  const type = quizObj ? "quiz" : assignObj ? (isCheckpoint ? "sub_assignment" : "assignment") : "unknown";
  const course = safeId(raw.course_id) ?? safeId(payload.course_id);
  const id = sourceId(payload.id != null ? payload.id : raw.assignment_id != null ? raw.assignment_id : raw.quiz_id);
  const submission = payload.submission && typeof payload.submission === "object" ? payload.submission : null;
  return {
    source: "users/self/todo",
    todoType: typeof raw.type === "string" && raw.type.trim() ? raw.type.trim() : "unknown",
    type,
    course,
    id,
    assignment: !isCheckpoint ? sourceId(assignObj?.id ?? quizObj?.assignment_id) : null,
    cancelled: explicitlyCancelled(payload),
    quiz: quizObj ? sourceId(quizObj.id) : null,
    parentAssignment: safeId(raw.parent_assignment_id),
    checkpointLabel: raw.checkpoint_label != null ? String(raw.checkpoint_label).slice(0, 40) : null,
    title: plain(payload.name != null ? payload.name : payload.title),
    due: isoOrNull(payload.due_at),
    open: isoOrNull(payload.unlock_at),
    close: isoOrNull(payload.lock_at),
    created: isoOrNull(payload.created_at),
    points: Number.isFinite(payload.points_possible) ? payload.points_possible : null,
    state: submission && submission.submitted_at ? "submitted" : "unknown",
    contextName: raw.context_name ? plain(raw.context_name).slice(0, 160) || null : null,
    htmlUrl: safeCanvasPath(raw.html_url, origin),
    sources: ["users/self/todo"]
  };
}

function normalizeMissingSubmission(raw, origin) {
  if (!raw || typeof raw !== "object") return null;
  const course = safeId(raw.course_id) ?? courseFromContext(raw.context_code) ?? safeId(raw.course?.id);
  const override = raw.planner_override && typeof raw.planner_override === "object" ? raw.planner_override : null;
  return {
    source: "users/self/missing_submissions",
    type: "assignment",
    course,
    id: sourceId(raw.id),
    title: plain(raw.name != null ? raw.name : raw.title),
    due: isoOrNull(raw.due_at),
    open: isoOrNull(raw.unlock_at),
    close: isoOrNull(raw.lock_at),
    created: isoOrNull(raw.created_at),
    quiz: raw.is_quiz_assignment === true,
    types: Array.isArray(raw.submission_types) ? raw.submission_types.slice(0, 10) : [],
    points: Number.isFinite(raw.points_possible) ? raw.points_possible : null,
    missing: true,
    state: "missing",
    plannerOverride: override
      ? { markedComplete: override.marked_complete === true, dismissed: override.dismissed === true }
      : null,
    htmlUrl: safeCanvasPath(raw.html_url, origin),
    sources: ["users/self/missing_submissions"]
  };
}

function compareSupplemental(a, b) {
  const ad = a.due != null && Number.isFinite(Date.parse(a.due)) ? Date.parse(a.due) : Number.POSITIVE_INFINITY;
  const bd = b.due != null && Number.isFinite(Date.parse(b.due)) ? Date.parse(b.due) : Number.POSITIVE_INFINITY;
  if (ad !== bd) return ad - bd;
  const ac = a.course ?? -1;
  const bc = b.course ?? -1;
  if (ac !== bc) return ac - bc;
  const at = `${a.type}:${a.todoType || ""}:${a.id ?? ""}`;
  const bt = `${b.type}:${b.todoType || ""}:${b.id ?? ""}`;
  return at < bt ? -1 : at > bt ? 1 : 0;
}

function dedupeRecords(list, keyFn) {
  const out = [];
  const byKey = new Map();
  for (const item of list) {
    const key = keyFn(item);
    if (key == null) {
      out.push(item);
      continue;
    }
    const previous = byKey.get(key);
    if (previous) {
      addSources(previous, item.sources || []);
      continue;
    }
    byKey.set(key, item);
    out.push(item);
  }
  return out;
}

// Keep weak planner references visible for verification.
function feedsUnsafeReason(entry, courseMap) {
  if (entry.type !== "assignment" && entry.type !== "quiz") return null;
  const cid = safeId(entry.course);
  if (cid == null) return "course-missing";
  if (!courseMap.has(cid)) return "course-out-of-scope";
  if (!entry.title) return "title-missing";
  const target =
    entry.type === "quiz" && !entry.assignment
      ? safeId(entry.id)
      : safeId(entry.assignment) ?? safeId(entry.id);
  if (target == null) return "id-missing";
  return null;
}

// No title/date fallback. An unidentifiable occurrence is scoped to its window.
function canvasIdentity(item) {
  const type = String(item.type || item.plannableType || "unknown");
  const id = item.id ?? item.plannableId;
  const courseScope = item.course && !item.groupId && (!item.contextType || /^course$/i.test(item.contextType));
  const context = courseScope ? String(item.course)
    : JSON.stringify([item.course, item.groupId, item.contextType, item.contextId ?? (item.groupId ? null : item.contextName)]);
  const key = id != null ? String(id) : item.htmlUrl ? "path:" + item.htmlUrl : "unknown:" + item.occurrence;
  return `canvas:${context}:${type}:${key}`;
}

async function readCanvasHttp(options = {}) {
  const token = String(options.token || "").trim();
  if (!token) {
    throw new SyncError(STATUS.CONFIG_MISSING, "尚未配置 Canvas 个人访问令牌（SJTU_CANVAS_TOKEN）。");
  }
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const origin = options.canvasOrigin || CANVAS_ORIGIN;
  const from = beijingYmd(now, -30);
  const to = beijingYmd(now, 60);
  const sidebarStart = beijingDayStartIso(now, -SIDEBAR_LOOKBACK_DAYS);
  const futureStart = beijingDayStartIso(now, 0);
  const pastEnd = new Date(now).toISOString();

  const errors = [];
  const gaps = [];
  const warnings = [];
  const sourceStats = new Map();

  function ensureStat(id, label, required) {
    let stat = sourceStats.get(id);
    if (!stat) {
      stat = { id, label, required, status: "ok", count: 0, pages: 0, requests: 0, failures: 0 };
      sourceStats.set(id, stat);
    }
    return stat;
  }
  function recordMeta(id, label, required, meta) {
    const stat = ensureStat(id, label, required);
    stat.count += Array.isArray(meta.rows) ? meta.rows.length : 0;
    stat.pages += meta.pages || 0;
    stat.requests += 1;
    if (meta.totalItems != null) stat.totalItems = (stat.totalItems || 0) + meta.totalItems;
    return stat;
  }
  function recordFailure(id, label, required, classified) {
    const stat = ensureStat(id, label, required);
    stat.status = "failed";
    stat.failures += 1;
    stat.requests += 1;
    const gap = { id, label, required, status: classified.code || STATUS.ERROR, reason: classified.reason || "未知错误" };
    gaps.push(gap);
    return gap;
  }
  async function requiredList(id, label, apiPath, fetchOptions = {}) {
    try {
      const meta = await fetchCanvasListMeta(apiPath, token, { ...options, ...fetchOptions });
      recordMeta(id, label, true, meta);
      return meta.rows;
    } catch (err) {
      if (isAuthExpired(err)) throw err;
      const classified = classifyError(err, STATUS.ERROR);
      recordFailure(id, label, true, classified);
      errors.push(label);
      return [];
    }
  }
  async function supplementalList(id, label, apiPath, fetchOptions = {}) {
    try {
      const meta = await fetchCanvasListMeta(apiPath, token, { ...options, ...fetchOptions });
      recordMeta(id, label, false, meta);
      return { ok: true, rows: meta.rows };
    } catch (err) {
      if (supplementalAuthFatal(err)) throw err;
      const classified =
        isAuthExpired(err) && /HTTP 403/i.test(String(err.message || ""))
          ? { code: STATUS.ERROR, reason: "补充来源拒绝读取（HTTP 403），已记录覆盖缺口，请检查令牌权限。" }
          : classifyError(err, STATUS.ERROR);
      recordFailure(id, label, false, classified);
      return { ok: false, rows: [] };
    }
  }
  async function supplementalJson(id, label, apiPath) {
    try {
      const { payload } = await fetchCanvasJson(new URL("/api/v1/" + apiPath.replace(/^\/+/, ""), origin).href, token, options);
      const stat = ensureStat(id, label, false);
      stat.count += 1;
      stat.pages += 1;
      stat.requests += 1;
      return { ok: true, payload };
    } catch (err) {
      if (supplementalAuthFatal(err)) throw err;
      const classified =
        isAuthExpired(err) && /HTTP 403/i.test(String(err.message || ""))
          ? { code: STATUS.ERROR, reason: "补充来源拒绝读取（HTTP 403），已记录覆盖缺口，请检查令牌权限。" }
          : classifyError(err, STATUS.ERROR);
      recordFailure(id, label, false, classified);
      return { ok: false, payload: null };
    }
  }

  // Verify token first so 401/403 is reported immediately with zero ambiguity.
  await verifyCanvasToken({ ...options, token });
  recordMeta("verify", "令牌校验", true, { rows: [], pages: 1 });

  // Take union of dashboard_cards and active student courses by stable numeric course ID.
  let cardsMeta;
  try {
    cardsMeta = await fetchCanvasListMeta("dashboard/dashboard_cards", token, options);
  } catch (err) {
    if (isAuthExpired(err)) throw err;
    throw err;
  }
  recordMeta("cards", "控制面板卡片", true, cardsMeta);
  const cards = cardsMeta.rows;

  let activeCourses = [];
  try {
    const meta = await fetchCanvasListMeta("courses?enrollment_state=active", token, options);
    activeCourses = meta.rows;
    recordMeta("courses", "在读课程", true, meta);
  } catch (err) {
    if (isAuthExpired(err)) throw err;
    const classified = classifyError(err, STATUS.ERROR);
    recordFailure("courses", "在读课程", true, classified);
    errors.push("在读课程列表");
  }

  const courseMap = new Map();
  for (const c of cards) {
    if (c.enrollmentType === "StudentEnrollment" && c.published !== false && /^\d+$/.test(String(c.id || ""))) {
      const id = Number(c.id);
      const name = plain(c.shortName || c.originalName || c.courseCode).slice(0, 120);
      if (name) courseMap.set(id, { id, name });
    }
  }
  for (const c of activeCourses) {
    if (!Number.isSafeInteger(Number(c?.id)) || Number(c.id) <= 0) continue;
    const isStudent = !Array.isArray(c.enrollments) || c.enrollments.length === 0 ||
      c.enrollments.some(e => e.type === "student" || e.role === "StudentEnrollment");
    if (!isStudent || c.access_restricted_by_date) continue;
    const id = Number(c.id);
    if (!courseMap.has(id)) {
      const name = plain(c.name || c.course_code).slice(0, 120);
      if (name) courseMap.set(id, { id, name });
    }
  }

  for (const c of [...cards,...activeCourses]) {
    const course = courseMap.get(safeId(c?.id));
    if (!course) continue;
    const term = c.semester || c.term?.name || (typeof c.term === "string" ? c.term : "");
    if (term) course.semester = plain(term).slice(0,60);
    if (c.course_code || c.courseCode) course.courseCode = plain(c.course_code || c.courseCode).slice(0,80);
  }
  const courses = [...courseMap.values()];
  if (!courses.length) {
    throw new SyncError(STATUS.LAYOUT_CHANGED, "没有读到在读课程，请核实 Canvas 账户与令牌权限。");
  }

  // Required per-course assignments.
  const assignments = [];
  for (const course of courses) {
    const rows = await requiredList(
      "assignments",
      course.name + "作业",
      `courses/${course.id}/assignments?include[]=submission`
    );
    for (const x of rows) {
      if (x.published === false) continue;
      assignments.push(normalizeAssignment(x, course.id));
    }
  }

  // Required announcements and course calendar events (default display windows kept as before).
  const notices = [];
  const events = [];
  for (let i = 0; i < courses.length; i += 10) {
    const batch = courses.slice(i, i + 10);
    const refs = batch.map(c => "context_codes[]=course_" + c.id).join("&");
    const batchNo = i / 10 + 1;
    const nRows = await requiredList(
      "announcements",
      "课程公告 " + batchNo,
      `announcements?${refs}&start_date=${from}&end_date=${beijingYmd(now, 1)}`
    );
    for (const x of nRows) {
      const course = Number(String(x.context_code).replace(/^course_/, ""));
      const published = x.posted_at || x.delayed_post_at || x.created_at;
      if (!batch.some(c => c.id === course) || !published || Date.parse(published) > now || x.published === false) continue;
      notices.push(normalizeNotice(x, course));
    }

    const eRows = await requiredList(
      "calendar_events",
      "课程日历 " + batchNo,
      `calendar_events?type=event&${refs}&start_date=${from}&end_date=${to}`
    );
    for (const x of eRows) {
      const course = Number(String(x.context_code).replace(/^course_/, ""));
      if (!batch.some(c => c.id === course) || (!x.start_at && !explicitlyCancelled(x))) continue;
      events.push(normalizeEvent(x, course));
    }
  }

  // Required planner windows. These mirror Canvas's own UI requests:
  //   sidebar: start = two weeks ago (Beijing start of day), order asc, incomplete only, no end date;
  //            the UI shows the first 7 unfinished items, while we paginate the whole window.
  //   future:  start = today (Beijing start of day), order asc, no filter, no end date (list view).
  //   past:    end = now, order desc, no filter, no start date (list view / past To Do).
  // Open-ended windows let Canvas default the other bound to +/-10 years, so no small fixed window hides items.
  const plannerRequests = [
    {
      id: "planner:sidebar",
      label: "学习计划（侧栏）",
      params: { start_date: sidebarStart, order: "asc", filter: "incomplete_items", per_page: "100" }
    },
    {
      id: "planner:future",
      label: "学习计划（未来）",
      params: {
        start_date: futureStart,
        order: "asc",
        "include[]": ["all_courses", "account_calendars"],
        per_page: "100"
      }
    },
    {
      id: "planner:past",
      label: "学习计划（过去）",
      params: {
        end_date: pastEnd,
        order: "desc",
        "include[]": ["all_courses", "account_calendars"],
        per_page: "100"
      }
    }
  ];
  const plannerRawByWindow = [];
  for (const q of plannerRequests) {
    const rows = await requiredList(q.id, q.label, "planner/items?" + queryString(q.params), {
      validateTotal: options.strictPlannerTotal !== false,
      maxPages: Number.isSafeInteger(options.plannerMaxPages) && options.plannerMaxPages > 0 ? options.plannerMaxPages : 20
    });
    plannerRawByWindow.push({ q, rows });
  }

  const plannedByKey = new Map();
  const plannerRawByKey = new Map();
  for (const { q, rows } of plannerRawByWindow) {
    for (const [index, raw] of rows.entries()) {
      const normalized = normalizePlannerEntry(raw, q.id, origin);
      if (!normalized) {
        warnings.push({ code: "planner-item-invalid", source: q.id });
        continue;
      }
      if (normalized.entry.id == null && !normalized.entry.htmlUrl) {
        normalized.entry.identityUncertain = true;
        normalized.entry.occurrence = q.id + ":" + index;
      }
      const key = plannerKey(normalized.entry);
      const existing = plannedByKey.get(key);
      if (existing) {
        mergePlannerEntry(existing, normalized.entry);
      } else {
        plannedByKey.set(key, normalized.entry);
        plannerRawByKey.set(key, raw);
      }
      if (raw.plannable_date != null && normalized.entry.date == null) {
        warnings.push({
          code: "planner-date-invalid",
          source: q.id,
          type: normalized.entry.type,
          course: normalized.entry.course,
          id: normalized.entry.id
        });
      }
    }
  }
  const plannedCanonical = [...plannedByKey.values()].sort(comparePlannerEntries);

  // Required independent quiz metadata (courses with planned quiz items lacking a linked assignment).
  const quizCourseIds = [
    ...new Set(
      plannedCanonical
        .filter(e => e.type === "quiz" && e.assignment == null && e.course != null && courseMap.has(e.course))
        .map(e => e.course)
    )
  ].sort((a, b) => a - b);
  const quizRowsByCourse = new Map();
  for (const cid of quizCourseIds) {
    const rows = await requiredList("quizzes", "独立测验", `courses/${cid}/quizzes`);
    quizRowsByCourse.set(cid, rows);
  }
  const quizByKey = new Map();
  for (const [cid, rows] of quizRowsByCourse) {
    for (const q of rows) {
      const qid = safeId(q?.id);
      if (qid != null) quizByKey.set(`${cid}:${qid}`, q);
    }
  }
  for (const entry of plannedCanonical) {
    if (entry.type !== "quiz") continue;
    const q = entry.course != null && entry.id != null ? quizByKey.get(`${entry.course}:${String(entry.id)}`) : null;
    if (!q) continue;
    addSources(entry, ["quizzes"]);
    if (!entry.title && q.title) entry.title = plain(q.title);
    if (entry.assignment == null) entry.assignment = safeId(q.assignment_id);
    if (entry.due == null) entry.due = isoOrNull(q.due_at);
    if (entry.open == null) entry.open = isoOrNull(q.unlock_at);
    if (entry.close == null) entry.close = isoOrNull(q.lock_at);
    if (entry.created == null) entry.created = isoOrNull(q.created_at);
    if (entry.points == null && Number.isFinite(q.points_possible)) entry.points = q.points_possible;
    if (typeof q.quiz_type === "string" && q.quiz_type) entry.quizType = q.quiz_type;
  }

  // Supplemental sources: personal Todo and missing submissions. Failures here are coverage gaps, not fatal.
  const todoRes = await supplementalList(
    "todo",
    "个人 Todo",
    "users/self/todo?include[]=ungraded_quizzes&per_page=100"
  );
  const missingRes = await supplementalList(
    "missing_submissions",
    "缺交作业",
    "users/self/missing_submissions?include[]=planner_overrides&per_page=100"
  );
  const todoRaw = [];
  for (const raw of todoRes.rows) {
    const item = normalizeTodoItem(raw, origin);
    if (item) todoRaw.push(item);
    else warnings.push({ code: "todo-item-invalid", source: "users/self/todo" });
  }
  const missingRaw = [];
  for (const raw of missingRes.rows) {
    const item = normalizeMissingSubmission(raw, origin);
    if (item) missingRaw.push(item);
    else warnings.push({ code: "missing-submission-invalid", source: "users/self/missing_submissions" });
  }
  const todo = dedupeRecords(
    todoRaw,
    item => (item.id == null ? null : `${item.todoType}|${item.type}|${item.course ?? "none"}|${String(item.id)}`)
  );
  const missingSubmissions = dedupeRecords(
    missingRaw,
    item => (item.id == null ? null : `${item.course ?? "none"}|${String(item.id)}`)
  );
  todo.sort(compareSupplemental);
  missingSubmissions.sort(compareSupplemental);

  // ---------- Cross-check: assignments, notices, events, quizzes, todo, missing submissions ----------
  const assignmentByKey = new Map();
  for (const a of assignments) assignmentByKey.set(`${a.course}:${String(a.id)}`, a);
  const noticeByKey = new Map();
  for (const n of notices) noticeByKey.set(`${n.course}:${String(n.id)}`, n);
  const eventByKey = new Map();
  for (const e of events) eventByKey.set(`${e.course}:${String(e.id)}`, e);
  const canonicalByKey = new Map();
  for (const e of plannedCanonical) canonicalByKey.set(`${e.type}:${e.course ?? "none"}:${String(e.id ?? "")}`, e);
  // Assignment id -> planner entry, including quizzes/graded discussions whose planner item carries an
  // explicit assignment link (plannable_id is the quiz/topic id, not the assignment id).
  const canonicalByAssignmentKey = new Map();
  for (const e of plannedCanonical) {
    if (e.course == null) continue;
    const aid = e.assignment != null ? safeId(e.assignment) : e.type === "assignment" ? safeId(e.id) : null;
    if (aid == null) continue;
    const key = `${e.course}:${String(aid)}`;
    const previous = canonicalByAssignmentKey.get(key);
    if (!previous || (e.type === "assignment" && previous.type !== "assignment")) canonicalByAssignmentKey.set(key, e);
  }
  const plannerLabels = entry => entry.sources.filter(s => s.startsWith("planner:"));

  // 1) Planner items <-> course assignments & quizzes.
  for (const entry of plannedCanonical) {
    if (entry.course == null) continue;
    let assignment = null;
    if (entry.assignment != null) assignment = assignmentByKey.get(`${entry.course}:${String(entry.assignment)}`) || null;
    if (!assignment && entry.type === "assignment" && entry.id != null) {
      assignment = assignmentByKey.get(`${entry.course}:${String(entry.id)}`) || null;
    }
    if (assignment) {
      addSources(entry, ["assignments"]);
      addSources(assignment, plannerLabels(entry));
      if (!entry.title) entry.title = assignment.title;
      if (entry.due == null) entry.due = isoOrNull(assignment.due);
      if (entry.open == null) entry.open = isoOrNull(assignment.open);
      if (entry.close == null) entry.close = isoOrNull(assignment.close);
      if (entry.created == null) entry.created = isoOrNull(assignment.created);
      if (entry.points == null) entry.points = assignment.points;
      if (entry.type === "assignment" && entry.submitted == null) {
        if (assignment.state === "submitted") entry.submitted = true;
        else if (assignment.state === "unsubmitted") entry.submitted = false;
      }
      entry.completed = entry.markedComplete || entry.submitted === true;
    }
  }

  // 2) Planner announcements <-> notices (and merge older announcements discovered only through planner).
  let noticesAddedFromPlanner = 0;
  const noticesNeedingDetail = [];
  for (const entry of plannedCanonical) {
    if (entry.type !== "announcement") continue;
    if (entry.course == null || !courseMap.has(entry.course)) {
      warnings.push({
        code: "planner-announcement-retained-only",
        type: entry.type,
        course: entry.course,
        id: entry.id,
        reason: entry.course == null ? "course-missing" : "course-out-of-scope"
      });
      continue;
    }
    const nid = safeId(entry.id);
    if (nid == null) {
      warnings.push({ code: "planner-announcement-retained-only", type: entry.type, course: entry.course, id: entry.id, reason: "id-invalid" });
      continue;
    }
    const aux = plannerRawByKey.get(plannerKey(entry));
    const p = aux && aux.plannable && typeof aux.plannable === "object" ? aux.plannable : {};
    const key = `${entry.course}:${String(nid)}`;
    let notice = noticeByKey.get(key);
    if (!notice) {
      const published = entry.date || isoOrNull(p.posted_at) || isoOrNull(p.created_at);
      if (!published || !Number.isFinite(Date.parse(published)) || Date.parse(published) > now) {
        warnings.push({
          code: "planner-announcement-retained-only",
          type: entry.type,
          course: entry.course,
          id: entry.id,
          reason: "date-missing-or-unpublished"
        });
        continue;
      }
      notice = {
        course: entry.course,
        id: nid,
        title: entry.title,
        date: published,
        text: plain(p.message),
        updated: isoOrNull(p.updated_at) || isoOrNull(p.created_at),
        read: p.read_state === "read",
        attachments: Array.isArray(p.attachments) ? p.attachments.length : 0,
        images: (p.message?.match(/<img\b/gi) || []).length,
        sources: plannerLabels(entry).slice()
      };
      notices.push(notice);
      noticeByKey.set(key, notice);
      noticesAddedFromPlanner += 1;
      // Canvas's planner serializer omits announcement message/posted_at, so an announcement older
      // than the default 30-day announcements window has no body yet. Recover it read-only below.
      if (!plain(p.message)) noticesNeedingDetail.push({ notice, entry, nid });
    } else {
      addSources(notice, plannerLabels(entry));
    }
    addSources(entry, ["announcements"]);
  }
  for (const { notice, entry, nid } of noticesNeedingDetail) {
    const detailLabel = `旧公告正文 ${entry.course}:${nid}`;
    const detail = await supplementalJson(
      "announcement_details",
      "旧公告正文",
      `courses/${entry.course}/discussion_topics/${nid}`
    );
    if (!detail.ok) continue;
    const payload = detail.payload && typeof detail.payload === "object" ? detail.payload : null;
    if (
      !payload ||
      payload.published === false ||
      ["deleted", "unpublished"].includes(payload.workflow_state) ||
      !plain(payload.message)
    ) {
      warnings.push({
        code: "old-announcement-detail-unusable",
        source: "announcement_details",
        course: entry.course,
        id: nid,
        label: detailLabel
      });
      continue;
    }
    const posted = isoOrNull(payload.posted_at) || isoOrNull(payload.delayed_post_at) || isoOrNull(payload.created_at);
    if (posted && Number.isFinite(Date.parse(posted)) && Date.parse(posted) <= now) notice.date = posted;
    if (!notice.title && payload.title) notice.title = plain(payload.title);
    notice.text = plain(payload.message);
    notice.updated = isoOrNull(payload.updated_at) || notice.updated;
    notice.read = payload.read_state === "read";
    if (Array.isArray(payload.attachments)) notice.attachments = payload.attachments.length;
    notice.images = (payload.message?.match(/<img\b/gi) || []).length;
    addSources(notice, ["announcement_details"]);
  }

  // 3) Planner calendar events <-> events (merge far-future/past events seen only through planner).
  let eventsAddedFromPlanner = 0;
  for (const entry of plannedCanonical) {
    if (entry.type !== "calendar_event") continue;
    if (entry.course == null || !courseMap.has(entry.course)) {
      warnings.push({
        code: "planner-event-retained-only",
        type: entry.type,
        course: entry.course,
        id: entry.id,
        reason: entry.course == null ? "course-missing" : "course-out-of-scope"
      });
      continue;
    }
    const eid = safeId(entry.id);
    if (eid == null) {
      warnings.push({ code: "planner-event-retained-only", type: entry.type, course: entry.course, id: entry.id, reason: "id-invalid" });
      continue;
    }
    const aux = plannerRawByKey.get(plannerKey(entry));
    const p = aux && aux.plannable && typeof aux.plannable === "object" ? aux.plannable : {};
    if (p.workflow_state === "deleted") {
      warnings.push({ code: "planner-event-retained-only", type: entry.type, course: entry.course, id: entry.id, reason: "deleted" });
      continue;
    }
    // For calendar events, Canvas sets plannable_date to start_at (falling back to created_at if
    // start_at is absent). Only treat it as a calendar event when plannable.start_at is explicit.
    const date = isoOrNull(p.start_at);
    if (!date || !Number.isFinite(Date.parse(date))) {
      warnings.push({ code: "planner-event-retained-only", type: entry.type, course: entry.course, id: entry.id, reason: "date-missing" });
      continue;
    }
    const key = `${entry.course}:${String(eid)}`;
    let event = eventByKey.get(key);
    if (!event) {
      event = {
        course: entry.course,
        id: eid,
        title: entry.title,
        date,
        end: isoOrNull(p.end_at),
        allDay: !!p.all_day,
        place: plain(p.location_name),
        sources: plannerLabels(entry).slice()
      };
      events.push(event);
      eventByKey.set(key, event);
      eventsAddedFromPlanner += 1;
    } else {
      addSources(event, plannerLabels(entry));
    }
    addSources(entry, ["calendar_events"]);
  }

  // 4) Todo / missing submissions <-> planner / assignments / quizzes.
  const missingByAssignmentKey = new Map();
  for (const m of missingSubmissions) {
    if (m.course != null && m.id != null) missingByAssignmentKey.set(`${m.course}:${String(m.id)}`, m);
  }
  const todoByAssignmentKey = new Map();
  for (const item of todo) {
    if (item.todoType === "submitting" && item.type === "assignment" && item.course != null && item.id != null) {
      todoByAssignmentKey.set(`${item.course}:${String(item.id)}`, item);
    }
  }
  for (const item of todo) {
    if (item.course == null || item.id == null) {
      warnings.push({
        code: "supplemental-item-incomplete",
        source: item.source,
        todoType: item.todoType,
        type: item.type,
        course: item.course,
        id: item.id
      });
      continue;
    }
    if (!courseMap.has(item.course)) {
      warnings.push({
        code: "supplemental-course-out-of-scope",
        source: item.source,
        todoType: item.todoType,
        type: item.type,
        course: item.course,
        id: item.id
      });
    }
    if (item.todoType !== "submitting") continue; // grading/teacher-side todos stay in `todo` but never mark student items
    const planned =
      canonicalByKey.get(`${item.type}:${item.course}:${String(item.id)}`) ||
      (item.type === "assignment" ? canonicalByAssignmentKey.get(`${item.course}:${String(item.id)}`) : null);
    if (planned) {
      addSources(planned, ["users/self/todo"]);
      addSources(item, plannerLabels(planned));
    }
    if (item.type === "assignment") {
      const a = assignmentByKey.get(`${item.course}:${String(item.id)}`);
      if (a) {
        addSources(item, ["assignments"]);
        addSources(a, plannerLabels(planned || { sources: [] }));
        addSources(a, ["users/self/todo"]);
      }
      const m = missingByAssignmentKey.get(`${item.course}:${String(item.id)}`);
      if (m) {
        addSources(item, ["users/self/missing_submissions"]);
        addSources(m, ["users/self/todo"]);
      }
    } else if (item.type === "quiz") {
      if (quizByKey.has(`${item.course}:${String(item.id)}`)) addSources(item, ["quizzes"]);
    }
  }
  for (const m of missingSubmissions) {
    if (m.course == null || m.id == null) {
      warnings.push({
        code: "supplemental-item-incomplete",
        source: m.source,
        type: m.type,
        course: m.course,
        id: m.id
      });
      continue;
    }
    if (!courseMap.has(m.course)) {
      warnings.push({
        code: "supplemental-course-out-of-scope",
        source: m.source,
        type: m.type,
        course: m.course,
        id: m.id
      });
    }
    const planned = canonicalByAssignmentKey.get(`${m.course}:${String(m.id)}`) || null;
    if (planned) {
      addSources(planned, ["users/self/missing_submissions"]);
      addSources(m, plannerLabels(planned));
    }
    const a = assignmentByKey.get(`${m.course}:${String(m.id)}`);
    if (a) {
      addSources(m, ["assignments"]);
      addSources(a, plannerLabels(planned || { sources: [] }));
      addSources(a, ["users/self/missing_submissions"]);
    }
    const t = todoByAssignmentKey.get(`${m.course}:${String(m.id)}`);
    if (t) {
      addSources(m, ["users/self/todo"]);
      addSources(t, ["users/self/missing_submissions"]);
    }
  }

  // Separate items that need verification, keeping them visible in the same feed.
  const planned = [];
  const plannedUnmapped = [];
  const unmappedReasons = {};
  for (const entry of plannedCanonical) {
    const reason = feedsUnsafeReason(entry, courseMap);
    if (reason) {
      plannedUnmapped.push({ ...entry, unmappedReason: reason });
      unmappedReasons[reason] = (unmappedReasons[reason] || 0) + 1;
    } else {
      planned.push(entry);
    }
  }

  // ---------- Coverage metadata (explicit, never silently claim complete) ----------
  const unknownTypeCounts = {};
  for (const entry of plannedCanonical) {
    if (!KNOWN_FEED_PLANNER_TYPES.has(entry.type)) unknownTypeCounts[entry.type] = (unknownTypeCounts[entry.type] || 0) + 1;
  }
  const unknownTypes = {};
  for (const key of Object.keys(unknownTypeCounts).sort()) unknownTypes[key] = unknownTypeCounts[key];

  const queryComplete = errors.length === 0 && gaps.length === 0;
  const complete = queryComplete && plannedUnmapped.length === 0;
  const status = errors.length > 0 ? "failed" : complete ? "complete" : "partial";

  const countBySource = (key, pred) => plannedCanonical.filter(e => e.sources.includes(key) && (!pred || pred(e))).length;
  const crossCheck = {
    plannedTotal: plannedCanonical.length,
    plannedLinkedToAssignments: countBySource("assignments"),
    plannedLinkedToQuizzes: countBySource("quizzes"),
    plannedLinkedToNotices: countBySource("announcements"),
    plannedLinkedToEvents: countBySource("calendar_events"),
    plannedLinkedToTodo: countBySource("users/self/todo"),
    plannedLinkedToMissing: countBySource("users/self/missing_submissions"),
    noticesAddedFromPlanner,
    eventsAddedFromPlanner,
    todoItemsLinkedToPlanner: todo.filter(item => item.sources.some(s => s.startsWith("planner:"))).length,
    missingSubmissionsLinkedToPlanner: missingSubmissions.filter(item => item.sources.some(s => s.startsWith("planner:"))).length
  };

  return {
    provider: "canvas",
    time: now,
    from,
    to,
    sidebarStart,
    futureStart,
    pastEnd,
    courses,
    assignments,
    notices,
    events,
    planned,
    plannedUnmapped,
    todo,
    missingSubmissions,
    errors,
    coverage: {
      status,
      complete,
      queryComplete,
      gaps,
      warnings,
      sources: [...sourceStats.values()],
      windows: {
        sidebarStart,
        futureStart,
        pastEnd,
        announcementFrom: from,
        announcementTo: beijingYmd(now, 1),
        calendarFrom: from,
        calendarTo: to
      },
      counts: {
        courses: courses.length,
        assignments: assignments.length,
        notices: notices.length,
        events: events.length,
        planned: planned.length,
        plannedUnmapped: plannedUnmapped.length,
        todo: todo.length,
        missingSubmissions: missingSubmissions.length
      },
      planner: {
        queries: plannerRequests.map(q => ({ id: q.id, params: q.params })),
        totalItems: plannedCanonical.length,
        completed: plannedCanonical.filter(e => e.completed).length,
        unknownTypes
      },
      unmappedPlanned: { count: plannedUnmapped.length, reasons: unmappedReasons },
      crossCheck
    }
  };
}

module.exports = {
  CANVAS_ORIGIN,
  SIDEBAR_LOOKBACK_DAYS,
  plain,
  beijingYmd,
  beijingDayStartIso,
  fetchCanvasJson,
  fetchCanvasListMeta,
  fetchCanvasList,
  verifyCanvasToken,
  readCanvasHttp,
  canvasIdentity
};
