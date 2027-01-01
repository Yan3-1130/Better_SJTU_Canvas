"use strict";
// Zero-browser, pure-HTTP client for SJTU AI 好课 (sjtu.aihaoke.net):
// 1. All-course AI 好课 discovery via Canvas official sessionless_launch -> LTI 1.3 -> lms-chats-server/course_info
// 2. Evidence-based Canvas course <-> AI 好课 class matching (IDs first, semester/class verification, no blind picking)
// 3. Pure-HTTP paginated student class listing (/api/teach/instance/listMyClass)
// 4. Pure-HTTP paginated Learning Tasks (/api/learn/task/listTask) & Bulletins (/api/learn/bulletin/queryClassBulletin)
// 5. Fine-grained per-course error isolation (course license expired, permission denied, auth expired, network, layout, empty)
// 6. Pure-HTTP rolling ticket renewal (/api/auth/getTicket + /api/auth/loginByTicket)
// Strictly read-only. Never submits tasks, never touches answers/quizzes, never uses a browser.

const crypto = require("node:crypto");
const { STATUS, SyncError, classifyError } = require("./session.cjs");
const { CANVAS_ORIGIN, fetchCanvasJson } = require("./canvas-http.cjs");

const AIHAOKE_ORIGIN = "https://sjtu.aihaoke.net";
const LMS_ORIGIN = "https://lms.sjtu.edu.cn";
const DEFAULT_AI_TOOL_ID = "9923";

const AIHAOKE_STATUS = Object.freeze({
  OK: STATUS.OK,
  EMPTY: "empty",
  PARTIAL: STATUS.PARTIAL,
  NOT_ENABLED: "not_enabled",
  DISCOVERY_NOT_RUN: "discovery_not_run",
  NO_SIS_ID: "no_sis_id",
  UNMATCHED: "unmatched",
  AMBIGUOUS_MAPPING: "ambiguous_mapping",
  NEEDS_VERIFICATION: "needs_verification",
  COURSE_LICENSE_EXPIRED: "course_license_expired",
  PERMISSION_DENIED: "permission_denied",
  AUTH_EXPIRED: STATUS.AUTH_EXPIRED,
  CONFIG_MISSING: STATUS.CONFIG_MISSING,
  NETWORK_ERROR: STATUS.NETWORK_ERROR,
  LAYOUT_CHANGED: STATUS.LAYOUT_CHANGED,
  SKIPPED: "skipped",
  ERROR: STATUS.ERROR
});

const COURSE_LICENSE_EXPIRED_RE = /超出授权运行时长|授权运行时长|购买运行权益|运行权益.{0,8}(?:到期|过期|不足|耗尽)|课程授权.{0,8}(?:到期|过期|结束|受限)/i;
const AUTH_EXPIRED_MSG_RE = /未登录|请先登录|登录.{0,6}(?:失效|过期|超时)|token.{0,6}(?:过期|无效|失效)|ticket.{0,6}(?:过期|无效|失效)|票据.{0,6}(?:过期|无效|失效)|重新登录|认证.{0,6}(?:失效|过期)|身份.{0,6}(?:失效|过期)/i;
const PERMISSION_DENIED_MSG_RE = /无权限|没有权限|权限不足|无权访问|无权查看|未加入该班|非本班成员|不在该班级|课程未开放|班级已关闭|禁止访问/i;

function sleep(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise(resolve => setTimeout(resolve, ms));
}

function toPositiveInt(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "boolean") return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function cleanSingleLine(value, maxLen = 240) {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function isAllowedCampusHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  return h === "oc.sjtu.edu.cn" || h.endsWith(".sjtu.edu.cn") ||
    h === "sjtu.aihaoke.net" || h.endsWith(".aihaoke.net");
}

function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&(?:nbsp|ensp|emsp);/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

// Keep readable text only for bulletins. Strip scripts/tags and avoid copying signed links or images.
function plainBulletinText(html, maxLen = 5500) {
  const stripped = String(html || "")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<(?:br|hr|\/p|\/div|\/tr|\/li|\/h\d)\b[^>]*>/gi, "\n")
    .replace(/<[^>]*>/g, " ");
  return decodeHtmlEntities(stripped)
    .replace(/https?:\/\/[^\s<>]+/gi, "[链接见原文]")
    .replace(/[^\S\n]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim()
    .slice(0, maxLen);
}

function redactSecrets(text, secrets = []) {
  let out = String(text || "");
  for (const s of secrets) {
    const val = String(s || "").trim();
    if (val.length >= 4) {
      out = out.split(val).join("[REDACTED]");
    }
  }
  out = out
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g, "[REDACTED_JWT]")
    .replace(/([?&](?:token|ticket|access_token|id_token|session_token|auth|authorization|code)=)[^&\s"'<>]+/gi, "$1[REDACTED]");
  return out.replace(/\s+/g, " ").trim();
}

function collectOptionSecrets(options = {}, extra = []) {
  const out = [];
  const push = v => {
    const s = String(v || "").trim();
    if (s) out.push(s);
  };
  push(options.token);
  push(options.ticket);
  push(options.canvasToken);
  push(options.credentials?.canvasToken);
  push(options.credentials?.aihaokeToken);
  push(options.credentials?.aihaokeTicket);
  for (const item of extra) push(item);
  return out;
}

function isValidYmd(ymd) {
  if (!/^\d{4}-\d\d-\d\d$/.test(ymd)) return false;
  if (ymd < "1900-01-01" || ymd > "2199-12-31") return false;
  const ms = Date.parse(ymd + "T00:00:00Z");
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === ymd;
}

function formatBeijingTimestamp(ms) {
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms + 8 * 3600000);
  if (!Number.isFinite(d.getTime())) return null;
  const iso = d.toISOString();
  const ymd = iso.slice(0, 10);
  if (!isValidYmd(ymd)) return null;
  return ymd + " " + iso.slice(11, 19);
}

// Normalize timestamps to China Standard Time (UTC+08:00) "YYYY-MM-DD HH:mm:ss".
// Returns { value: string|null, valid: boolean, ms: number|null }.
// Missing/empty inputs return { value: null, valid: true, ms: null } (never fabricates a date).
function normalizeBeijingTime(raw) {
  if (raw === null || raw === undefined) return { value: null, valid: true, ms: null };
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return { value: null, valid: false, ms: null };
    const ms = raw < 1e11 ? raw * 1000 : raw;
    const formatted = formatBeijingTimestamp(ms);
    return formatted ? { value: formatted, valid: true, ms } : { value: null, valid: false, ms: null };
  }
  if (typeof raw !== "string") return { value: null, valid: false, ms: null };
  const s = raw.trim();
  if (!s) return { value: null, valid: true, ms: null };

  if (/^\d{10,13}$/.test(s)) {
    const n = Number(s);
    const ms = s.length <= 10 ? n * 1000 : n;
    const formatted = formatBeijingTimestamp(ms);
    return formatted ? { value: formatted, valid: true, ms } : { value: null, valid: false, ms: null };
  }

  const localMatch = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?$/);
  if (localMatch) {
    const [, y, m, d, hh, mm, ss = "00"] = localMatch;
    const ymd = `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
    const hNum = Number(hh), mNum = Number(mm), sNum = Number(ss);
    if (!isValidYmd(ymd) || hNum > 23 || mNum > 59 || sNum > 59) {
      return { value: null, valid: false, ms: null };
    }
    const hms = `${hh.padStart(2, "0")}:${mm}:${ss}`;
    const ms = Date.parse(`${ymd}T${hms}+08:00`);
    return Number.isFinite(ms)
      ? { value: `${ymd} ${hms}`, valid: true, ms }
      : { value: null, valid: false, ms: null };
  }

  if (/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(s)) {
    const ymd = s.slice(0, 10);
    if (!isValidYmd(ymd)) return { value: null, valid: false, ms: null };
    const ms = Date.parse(s);
    const formatted = formatBeijingTimestamp(ms);
    return formatted ? { value: formatted, valid: true, ms } : { value: null, valid: false, ms: null };
  }

  return { value: null, valid: false, ms: null };
}

function normalizeFlag(raw) {
  if (raw === 1 || raw === "1" || raw === true) return 1;
  if (raw === 0 || raw === "0" || raw === false) return 0;
  return null;
}

function parseLtiForm(html, baseUrl) {
  const forms = [];
  const attr = (source, name) => {
    const m = source.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
    return m ? decodeHtmlEntities(m[1] ?? m[2] ?? m[3] ?? "") : "";
  };
  for (const formMatch of String(html || "").matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)) {
    const attrs = formMatch[1];
    const inner = formMatch[2];
    const rawAction = attr(attrs, "action");
    const method = (attr(attrs, "method") || "GET").toUpperCase();
    const id = attr(attrs, "id");
    const target = attr(attrs, "target");
    let actionUrl;
    try {
      actionUrl = new URL(rawAction || baseUrl, baseUrl).href;
    } catch {
      continue;
    }
    const fields = [];
    for (const m of inner.matchAll(/<input\b([^>]*)>/gi)) {
      const a = m[1];
      const name = attr(a, "name");
      if (!name) continue;
      const type = (attr(a, "type") || "text").toLowerCase();
      if (type === "submit" || type === "button" || type === "reset") continue;
      fields.push({ name, value: attr(a, "value") });
    }
    const isLti = target === "tool_content" || id === "tool_form" || id === "authorization_redirect_form" ||
      fields.some(f => ["oauth_signature", "lti_message_type", "id_token", "login_hint"].includes(f.name));
    if (isLti) forms.push({ actionUrl, method, id, target, fields });
  }
  return forms[0] || null;
}

class MemoryCookieJar {
  constructor() {
    this.cookies = [];
  }
  setFromResponse(urlStr, response) {
    const u = new URL(urlStr);
    const list = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
    for (const raw of list) {
      const parts = raw.split(";").map(s => s.trim());
      const eq = parts[0].indexOf("=");
      if (eq <= 0) continue;
      const name = parts[0].slice(0, eq).trim();
      const value = parts[0].slice(eq + 1).trim();
      let domain = u.hostname.toLowerCase();
      let hostOnly = true;
      let cookiePath = "/";
      let expired = false;
      for (const attr of parts.slice(1)) {
        const [k, ...rest] = attr.split("=");
        const key = k.trim().toLowerCase();
        const val = rest.join("=").trim();
        if (key === "domain" && val) {
          domain = val.replace(/^\./, "").toLowerCase();
          hostOnly = false;
        } else if (key === "path" && val) {
          cookiePath = val;
        } else if (key === "max-age" && Number(val) <= 0) {
          expired = true;
        } else if (key === "expires" && Number.isFinite(Date.parse(val)) && Date.parse(val) <= Date.now()) {
          expired = true;
        }
      }
      this.cookies = this.cookies.filter(c => !(c.name === name && c.domain === domain && c.path === cookiePath));
      if (!expired && value !== "") {
        this.cookies.push({ name, value, domain, hostOnly, path: cookiePath });
      }
    }
  }
  headerFor(urlStr) {
    const u = new URL(urlStr);
    const host = u.hostname.toLowerCase();
    return this.cookies
      .filter(c => (c.hostOnly ? host === c.domain : (host === c.domain || host.endsWith("." + c.domain))) && u.pathname.startsWith(c.path))
      .map(c => `${c.name}=${c.value}`)
      .join("; ");
  }
}

async function followLtiRedirects(startUrl, options = {}) {
  const fetchImpl = options.fetch || globalThis.fetch;
  const allowHost = options.allowHost || isAllowedCampusHost;
  const jar = options.jar || new MemoryCookieJar();
  const maxHops = options.maxHops || 10;
  const timeoutMs = options.timeoutMs || 15000;

  let currentUrl = startUrl;
  let method = "GET";
  let body = undefined;
  let contentType = undefined;
  let lastHtml = "";

  for (let hop = 0; hop < maxHops; hop++) {
    const u = new URL(currentUrl);
    if (!allowHost(u.hostname)) {
      throw new SyncError(STATUS.LAYOUT_CHANGED, `LTI 跳转目标不在受信任校园域名范围内（${u.hostname}）。`);
    }
    const headers = { Accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8" };
    if (contentType) headers["Content-Type"] = contentType;
    const cookie = jar.headerFor(currentUrl);
    if (cookie) headers.Cookie = cookie;

    let res;
    try {
      res = await fetchImpl(currentUrl, {
        method,
        headers,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (err) {
      const classified = classifyError(err, STATUS.NETWORK_ERROR);
      const secrets = collectOptionSecrets(options);
      throw new SyncError(
        classified.code,
        "LTI 课程发现请求失败或超时。",
        redactSecrets(classified.detail || "", secrets).slice(0, 180) || null,
        err
      );
    }

    jar.setFromResponse(currentUrl, res);
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      currentUrl = new URL(res.headers.get("location"), currentUrl).href;
      method = "GET";
      body = undefined;
      contentType = undefined;
      continue;
    }

    const resType = res.headers.get("content-type") || "";
    lastHtml = await res.text();
    if (/html/i.test(resType)) {
      const form = parseLtiForm(lastHtml, currentUrl);
      if (form && allowHost(new URL(form.actionUrl).hostname)) {
        if (form.method === "POST") {
          const params = new URLSearchParams();
          for (const f of form.fields) params.append(f.name, f.value);
          currentUrl = form.actionUrl;
          method = "POST";
          body = params.toString();
          contentType = "application/x-www-form-urlencoded";
        } else {
          const next = new URL(form.actionUrl);
          for (const f of form.fields) next.searchParams.append(f.name, f.value);
          currentUrl = next.href;
          method = "GET";
          body = undefined;
          contentType = undefined;
        }
        continue;
      }
    }
    return { finalUrl: currentUrl, html: lastHtml, status: res.status, jar };
  }
  throw new SyncError(STATUS.LAYOUT_CHANGED, "LTI 跳转次数超过上限。");
}

function decodeJwtPayloadSafe(jwt) {
  try {
    const parts = String(jwt || "").split(".");
    if (parts.length < 2) return null;
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function parseAihaokeDiscoveryEntry(item, fallbackName = "") {
  const link = String(item?.link || "").trim();
  if (!/aihaoke\.net/i.test(link)) return null;
  let u;
  try {
    u = new URL(link);
  } catch {
    throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课发现入口链接格式异常。");
  }
  const pathMatch = u.pathname.match(/\/student\/course\/(\d+)/);
  const classParam = u.searchParams.get("class") || u.searchParams.get("classId") || (pathMatch ? pathMatch[1] : null);
  const courseParam = u.searchParams.get("course") || u.searchParams.get("courseId") || null;
  const instanceParam = u.searchParams.get("instance") || u.searchParams.get("instanceId") || null;
  return {
    name: cleanSingleLine(String(item?.name || fallbackName || ""), 160),
    courseParam: courseParam ? String(courseParam).trim() : null,
    classParam: classParam ? String(classParam).trim() : null,
    instanceParam: instanceParam ? String(instanceParam).trim() : null,
    semester: cleanSingleLine(String(item?.semesterName || item?.semester || ""), 60) || null
  };
}

// Pure-HTTP all-course AI 好课 discovery via Canvas sessionless_launch -> lms.sjtu.edu.cn LTI 1.3.
// Zero hardcoded course names: automatically inspects every active Canvas course and distinguishes
// confirmed enabled, confirmed not_enabled, missing SIS ID, auth expiry, network failure, and layout change.
async function discoverAihaokeViaCanvas(options = {}) {
  const canvasToken = String(options.canvasToken || "").trim();
  const rawCourses = Array.isArray(options.courses) ? options.courses : [];
  if (!canvasToken || !rawCourses.length) return [];

  const courses = [];
  const seenCourseIds = new Set();
  for (const c of rawCourses) {
    const id = toPositiveInt(c?.id ?? c?.canvasCourseId);
    if (!id || seenCourseIds.has(id)) continue;
    seenCourseIds.add(id);
    courses.push({
      id,
      name: cleanSingleLine(String(c?.name || c?.canvasCourseName || ""), 160),
      courseCode: cleanSingleLine(String(c?.courseCode || c?.course_code || ""), 80),
      semester: cleanSingleLine(String(c?.semester || c?.term || ""), 60)
    });
  }
  if (!courses.length) return [];

  const canvasOrigin = options.canvasOrigin || CANVAS_ORIGIN;
  const lmsOrigin = options.lmsOrigin || LMS_ORIGIN;
  const fetchImpl = options.fetch || globalThis.fetch;
  const timeoutMs = options.timeoutMs || 15000;
  const allowHost = options.allowHost || isAllowedCampusHost;
  const delayMs = Number.isFinite(options.discoveryDelayMs) ? Math.max(0, options.discoveryDelayMs) : 0;
  const secrets = collectOptionSecrets(options, [canvasToken]);

  // Locate "SJTU AI工具箱" tool ID dynamically across courses (fallback to 9923)
  let toolId = options.aiToolId || DEFAULT_AI_TOOL_ID;
  for (const course of courses) {
    try {
      const { payload } = await fetchCanvasJson(
        `${canvasOrigin}/api/v1/courses/${course.id}/external_tools?include_parents=true&per_page=100`,
        canvasToken,
        options
      );
      if (Array.isArray(payload)) {
        const found = payload.find(t => /SJTU\s*AI\s*工具箱|SJTU\s*AI\s*Toolbox/i.test(String(t?.name || "")));
        if (found && /^\d+$/.test(String(found.id))) {
          toolId = String(found.id);
          break;
        }
      }
      break;
    } catch (err) {
      if (err instanceof SyncError && err.code === STATUS.AUTH_EXPIRED) throw err;
    }
  }

  // Establish a single in-memory Canvas web cookie jar via official sessionless_launch
  let launchUrl = "";
  let launchErr = null;
  for (const course of courses) {
    try {
      const sl = await fetchCanvasJson(
        `${canvasOrigin}/api/v1/courses/${course.id}/external_tools/sessionless_launch?id=${encodeURIComponent(toolId)}`,
        canvasToken,
        options
      );
      if (sl.payload?.url) {
        launchUrl = sl.payload.url;
        break;
      }
      launchErr = new SyncError(STATUS.LAYOUT_CHANGED, "Canvas sessionless_launch 未返回启动地址。");
    } catch (err) {
      if (err instanceof SyncError && err.code === STATUS.AUTH_EXPIRED) throw err;
      launchErr = err;
    }
  }
  if (!launchUrl) {
    throw launchErr || new SyncError(STATUS.LAYOUT_CHANGED, "Canvas sessionless_launch 未返回启动地址。");
  }

  const jar = new MemoryCookieJar();
  await followLtiRedirects(launchUrl, { fetch: fetchImpl, jar, maxHops: 5, timeoutMs, allowHost });

  const discovered = [];
  for (let idx = 0; idx < courses.length; idx++) {
    const course = courses[idx];
    if (idx > 0 && delayMs > 0) await sleep(delayMs);

    try {
      const lti = await followLtiRedirects(
        `${canvasOrigin}/courses/${course.id}/external_tools/${encodeURIComponent(toolId)}?launch_type=course_home_sub_navigation`,
        { fetch: fetchImpl, jar, maxHops: 12, timeoutMs, allowHost }
      );
      const finalUrlObj = new URL(lti.finalUrl);
      if (lti.status === 401 || lti.status === 403 || /\/login\b|jaccount|jalogin/i.test(finalUrlObj.hostname + finalUrlObj.pathname)) {
        throw new SyncError(STATUS.AUTH_EXPIRED, "Canvas LTI 会话认证失效，未能完成课程发现。");
      }
      if (lti.status >= 500 || lti.status === 429 || lti.status === 408) {
        throw new SyncError(STATUS.NETWORK_ERROR, `LTI 发现页面暂不可用（HTTP ${lti.status}）。`);
      }
      if (lti.status >= 400) {
        throw new SyncError(STATUS.LAYOUT_CHANGED, `LTI 发现页面返回异常状态（HTTP ${lti.status}）。`);
      }

      const lmsToken = finalUrlObj.searchParams.get("token");
      const claims = decodeJwtPayloadSafe(lmsToken);
      const custom = claims?.["https://purl.imsglobal.org/spec/lti/claim/custom"] || {};
      const sisId = String(custom.course_sis_id || "").trim();
      if (!sisId) {
        discovered.push({
          canvasCourseId: course.id,
          canvasCourseName: course.name,
          canvasCourseCode: course.courseCode || null,
          canvasSemester: course.semester || null,
          sisCourseId: null,
          hasAihaoke: false,
          status: AIHAOKE_STATUS.NO_SIS_ID,
          reason: "LTI 返回中缺少 course_sis_id，无法确认该课是否开通 AI 好课。",
          entries: []
        });
        continue;
      }

      let infoRes;
      try {
        infoRes = await fetchImpl(
          `${lmsOrigin}/lms-chats-server/course_info?courseId=${encodeURIComponent(sisId)}`,
          { headers: { Accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) }
        );
      } catch (err) {
        const classified = classifyError(err, STATUS.NETWORK_ERROR);
        throw new SyncError(
          classified.code,
          "请求 SJTU AI 工具箱课程信息失败或超时。",
          redactSecrets(classified.detail || "", secrets).slice(0, 180) || null,
          err
        );
      }

      if (infoRes.status === 401 || infoRes.status === 403 || (infoRes.status >= 300 && infoRes.status < 400)) {
        throw new SyncError(STATUS.AUTH_EXPIRED, `SJTU AI 工具箱课程信息接口认证受限（HTTP ${infoRes.status}）。`);
      }
      if (infoRes.status >= 500 || infoRes.status === 429 || infoRes.status === 408) {
        throw new SyncError(STATUS.NETWORK_ERROR, `SJTU AI 工具箱暂不可用（HTTP ${infoRes.status}）。`);
      }
      if (!infoRes.ok) {
        throw new SyncError(STATUS.LAYOUT_CHANGED, `SJTU AI 工具箱返回异常状态（HTTP ${infoRes.status}）。`);
      }

      let infoJson;
      try {
        infoJson = await infoRes.json();
      } catch {
        throw new SyncError(STATUS.LAYOUT_CHANGED, "SJTU AI 工具箱未返回有效 JSON。");
      }
      if (!infoJson || typeof infoJson !== "object" || Array.isArray(infoJson)) {
        throw new SyncError(STATUS.LAYOUT_CHANGED, "SJTU AI 工具箱返回结构异常。");
      }

      const apiStatus = infoJson.status;
      if (apiStatus === 401 || apiStatus === 403) {
        throw new SyncError(STATUS.AUTH_EXPIRED, "SJTU AI 工具箱课程信息接口认证已失效。");
      }
      if (typeof apiStatus === "number" && apiStatus >= 500) {
        throw new SyncError(STATUS.NETWORK_ERROR, `SJTU AI 工具箱课程信息服务异常（status=${apiStatus}）。`);
      }

      let items = [];
      if (Array.isArray(infoJson.courseInfo)) {
        items = infoJson.courseInfo;
      } else if (apiStatus === 400 || (apiStatus === 200 && infoJson.courseInfo == null)) {
        // Real SJTU lms-chats-server returns { status: 400 } when a course has no AI tool entry enabled.
        items = [];
      } else {
        throw new SyncError(STATUS.LAYOUT_CHANGED, "SJTU AI 工具箱未返回可识别的 courseInfo 结构。");
      }

      const aihaokeEntries = [];
      for (const item of items) {
        const parsed = parseAihaokeDiscoveryEntry(item, course.name);
        if (parsed) aihaokeEntries.push(parsed);
      }

      discovered.push({
        canvasCourseId: course.id,
        canvasCourseName: course.name,
        canvasCourseCode: course.courseCode || null,
        canvasSemester: course.semester || null,
        sisCourseId: sisId,
        hasAihaoke: aihaokeEntries.length > 0,
        status: aihaokeEntries.length > 0 ? "enabled" : AIHAOKE_STATUS.NOT_ENABLED,
        reason: null,
        entries: aihaokeEntries
      });
    } catch (err) {
      const classified = classifyError(err, STATUS.ERROR);
      discovered.push({
        canvasCourseId: course.id,
        canvasCourseName: course.name,
        canvasCourseCode: course.courseCode || null,
        canvasSemester: course.semester || null,
        sisCourseId: null,
        hasAihaoke: false,
        status: classified.code,
        reason: redactSecrets(classified.reason, secrets).slice(0, 200),
        entries: []
      });
    }
  }
  return discovered;
}

// Classify non-200 JSON business errors from sjtu.aihaoke.net cleanly.
// Distinguishes: course license runtime expiration, per-course permission denial,
// true account auth expiry, and transient service errors.
function classifyAihaokeBusinessError(code, rawMessage, options = {}) {
  const scope = options.scope || "account";
  const secrets = collectOptionSecrets(options);
  const msg = redactSecrets(rawMessage || "", secrets).slice(0, 180);

  if (COURSE_LICENSE_EXPIRED_RE.test(msg)) {
    return new SyncError(
      AIHAOKE_STATUS.COURSE_LICENSE_EXPIRED,
      `AI 好课课程授权受限（超出授权运行时长，code=${code}），已保留旧数据，账号认证仍有效。`,
      { apiCode: code, apiMessage: msg, category: AIHAOKE_STATUS.COURSE_LICENSE_EXPIRED }
    );
  }

  if (code === 401 || AUTH_EXPIRED_MSG_RE.test(msg)) {
    return new SyncError(
      STATUS.AUTH_EXPIRED,
      msg || "AI 好课认证已失效，需要重新获取授权。",
      { apiCode: code, apiMessage: msg, category: STATUS.AUTH_EXPIRED }
    );
  }

  if (scope === "course" && (code === 403 || PERMISSION_DENIED_MSG_RE.test(msg))) {
    return new SyncError(
      AIHAOKE_STATUS.PERMISSION_DENIED,
      msg ? `AI 好课单课权限受限（code=${code}）：${msg}` : `AI 好课单课权限受限（code=${code}），已保留旧数据。`,
      { apiCode: code, apiMessage: msg, category: AIHAOKE_STATUS.PERMISSION_DENIED }
    );
  }

  if (code === 403) {
    if (PERMISSION_DENIED_MSG_RE.test(msg)) {
      return new SyncError(
        AIHAOKE_STATUS.PERMISSION_DENIED,
        `AI 好课权限受限（code=${code}）：${msg}`,
        { apiCode: code, apiMessage: msg, category: AIHAOKE_STATUS.PERMISSION_DENIED }
      );
    }
    return new SyncError(
      STATUS.AUTH_EXPIRED,
      msg || "AI 好课认证已失效或无访问权限，需要重新获取授权。",
      { apiCode: code, apiMessage: msg, category: STATUS.AUTH_EXPIRED }
    );
  }

  return new SyncError(
    STATUS.NETWORK_ERROR,
    msg ? `AI 好课接口返回业务异常（code=${code}）：${msg}` : `AI 好课接口返回错误（code=${code}）。`,
    { apiCode: code, apiMessage: msg, category: STATUS.NETWORK_ERROR }
  );
}

async function postAihaokeJson(endpoint, body, token, options = {}) {
  const origin = options.aihaokeOrigin || AIHAOKE_ORIGIN;
  const fetchImpl = options.fetch || globalThis.fetch;
  const timeoutMs = options.timeoutMs || 15000;
  const scope = options.scope || "account";
  const secrets = collectOptionSecrets(options, [token]);

  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "X-Language": "zh-CN"
  };
  if (token) headers.Authorization = "Bearer " + token;

  let res;
  try {
    res = await fetchImpl(origin + endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...(body || {}), requestId: crypto.randomUUID() }),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (err) {
    const classified = classifyError(err, STATUS.NETWORK_ERROR);
    throw new SyncError(
      classified.code,
      "连接 AI 好课接口失败或超时，已保留已有数据。",
      redactSecrets(classified.detail || "", secrets).slice(0, 180) || null,
      err
    );
  }

  if (res.status === 401 || (res.status >= 300 && res.status < 400)) {
    throw new SyncError(STATUS.AUTH_EXPIRED, `AI 好课认证已过期或未授权（HTTP ${res.status}）。`);
  }
  if (res.status === 403) {
    if (scope === "course") {
      throw new SyncError(AIHAOKE_STATUS.PERMISSION_DENIED, "AI 好课单课访问权限受限（HTTP 403），已保留旧数据。");
    }
    throw new SyncError(STATUS.AUTH_EXPIRED, "AI 好课认证已过期或未授权（HTTP 403）。");
  }
  if (res.status >= 500 || res.status === 429 || res.status === 408) {
    throw new SyncError(STATUS.NETWORK_ERROR, `AI 好课服务暂不可用（HTTP ${res.status}），已保留已有数据。`);
  }
  if (!res.ok) {
    throw new SyncError(STATUS.LAYOUT_CHANGED, `AI 好课接口返回异常状态（HTTP ${res.status}）。`);
  }

  let json;
  try {
    json = await res.json();
  } catch {
    throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课接口未返回有效 JSON。");
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课接口返回非对象 JSON。");
  }

  const code = json.code;
  const msg = String(json.msg || json.message || "").trim();
  if (code !== 200) {
    throw classifyAihaokeBusinessError(code, msg, { ...options, scope, token });
  }
  return json.data;
}

async function verifyAihaokeToken(options = {}) {
  const token = String(options.token || "").trim();
  if (!token) {
    throw new SyncError(STATUS.CONFIG_MISSING, "尚未配置 AI 好课访问令牌或自动续期票据。");
  }
  const data = await postAihaokeJson("/api/auth/queryCurrentUserInfo", {}, token, { ...options, scope: "account" });
  if (!data || typeof data !== "object") {
    throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课用户信息接口格式变化。");
  }
  return {
    ok: true,
    roles: Array.isArray(data.roles) ? data.roles : [],
    token: typeof data.token === "string" && data.token.trim() ? data.token.trim() : token,
    ticket: typeof data.ticket === "string" && data.ticket.trim() ? data.ticket.trim() : ""
  };
}

async function mintAihaokeTicket(token, options = {}) {
  const data = await postAihaokeJson("/api/auth/getTicket", {}, token, { ...options, scope: "account" });
  const ticket = typeof data === "string" ? data : (typeof data?.data === "string" ? data.data : (typeof data?.ticket === "string" ? data.ticket : ""));
  return ticket.trim();
}

async function loginAihaokeByTicket(ticket, options = {}) {
  if (!ticket) {
    throw new SyncError(STATUS.AUTH_EXPIRED, "缺少 AI 好课自动续期票据，需要重新授权。");
  }
  const data = await postAihaokeJson("/api/auth/loginByTicket", { ticket }, null, { ...options, scope: "account" });
  const nextToken = typeof data === "string" ? data : (typeof data?.token === "string" ? data.token : "");
  const nextTicket = typeof data?.ticket === "string" && data.ticket.trim() ? data.ticket.trim() : "";
  if (!nextToken.trim()) {
    throw new SyncError(STATUS.AUTH_EXPIRED, "AI 好课续期票据已过期，未能换取新访问令牌。");
  }
  return { token: nextToken.trim(), ticket: nextTicket };
}

// Ensures a working AI 好课 token using pure-HTTP rolling renewal when needed.
// Returns { token, ticket, renewed } and notifies onCredentialsRotated when credentials change.
async function ensureAihaokeSession(options = {}) {
  let token = String(options.token || "").trim();
  let ticket = String(options.ticket || "").trim();
  let renewed = false;

  if (!token && !ticket) {
    throw new SyncError(STATUS.CONFIG_MISSING, "尚未配置 AI 好课访问令牌（SJTU_AIHAOKE_TOKEN）或续期票据（SJTU_AIHAOKE_TICKET）。");
  }

  if (token) {
    try {
      const verified = await verifyAihaokeToken({ ...options, token });
      if (verified.token) token = verified.token;
      if (verified.ticket && !ticket) ticket = verified.ticket;
      // Proactively mint a fresh rolling ticket while token is healthy so future runs can self-renew.
      if (options.mintRollingTicket !== false) {
        try {
          const freshTicket = await mintAihaokeTicket(token, options);
          if (freshTicket) ticket = freshTicket;
        } catch {}
      }
      if (typeof options.onCredentialsRotated === "function" && (token || ticket)) {
        await options.onCredentialsRotated({ token, ticket, renewed: false, updatedAt: Date.now() });
      }
      return { token, ticket, renewed: false };
    } catch (err) {
      if (!(err instanceof SyncError) || err.code !== STATUS.AUTH_EXPIRED) throw err;
      if (!ticket) throw err;
    }
  }

  const rotated = await loginAihaokeByTicket(ticket, options);
  token = rotated.token;
  ticket = rotated.ticket || ticket;
  renewed = true;
  if (options.mintRollingTicket !== false && !rotated.ticket) {
    try {
      const freshTicket = await mintAihaokeTicket(token, options);
      if (freshTicket) ticket = freshTicket;
    } catch {}
  }
  if (typeof options.onCredentialsRotated === "function") {
    await options.onCredentialsRotated({ token, ticket, renewed: true, updatedAt: Date.now() });
  }
  return { token, ticket, renewed };
}

function extractClassRows(data) {
  if (Array.isArray(data?.teachClassResponseList)) return data.teachClassResponseList;
  if (Array.isArray(data?.rowList)) return data.rowList;
  if (Array.isArray(data)) return data;
  return null;
}

function normalizeClassItem(c) {
  const classId = toPositiveInt(c?.classId);
  if (!classId) return null;
  const instanceName = cleanSingleLine(String(c.instanceName || ""), 160);
  const className = cleanSingleLine(String(c.className || ""), 160);
  return {
    classId,
    instanceId: toPositiveInt(c.instanceId),
    parentClassId: toPositiveInt(c.parentClassId),
    courseId: toPositiveInt(c.courseId ?? c.teachCourseId),
    courseCode: cleanSingleLine(String(c.courseCode || c.sisCourseId || c.externalCourseId || ""), 80),
    name: instanceName || className || `AI好课 ${classId}`,
    instanceName,
    className,
    semester: cleanSingleLine(String(c.semesterName || c.termName || c.semester || ""), 60),
    finishFlag: c.finishFlag ?? null
  };
}

// Validate metadata before any early return for an empty result.
function validatePage(page, rows, number, first = page) {
  const total = page?.totalRowCount ?? page?.total;
  const pages = page?.pageCount;
  if (page?.pageNo !== undefined && page.pageNo !== number) {
    throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课列表页码错乱，已保留上次结果。");
  }
  if ((total !== undefined && (!Number.isSafeInteger(total) || total < rows.length)) ||
      (page?.total !== undefined && page.total !== total) ||
      (pages !== undefined && (!Number.isSafeInteger(pages) || pages < 0 ||
        (pages === 0 && (total > 0 || rows.length)) || (pages > 1 && number === 1 && !rows.length))) ||
      (number > 1 && ((pages !== undefined && pages !== first.pageCount) ||
        total !== (first.totalRowCount ?? first.total)))) {
    throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课页码、页数或总数不一致，已保留上次结果。");
  }
}

// Paginated reader for /api/teach/instance/listMyClass with strict page/total/uniqueness guards.
async function listMyAihaokeClasses(token, options = {}) {
  const pageSize = toPositiveInt(options.classPageSize ?? options.pageSize) || 50;
  const maxPages = toPositiveInt(options.classMaxPages ?? options.maxPages) || 30;
  const maxClasses = toPositiveInt(options.maxClasses) || 500;

  const fetchPage = pageNo => postAihaokeJson(
    "/api/teach/instance/listMyClass",
    { page: { pageNo, pageSize } },
    token,
    { ...options, scope: "account" }
  );

  const first = await fetchPage(1);
  const firstRows = extractClassRows(first);
  if (!Array.isArray(firstRows)) {
    throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课课程列表接口格式变化。");
  }

  validatePage(first, firstRows, 1);
  const hasTotal = Number.isInteger(first?.totalRowCount ?? first?.total);
  const hasPageCount = Number.isInteger(first?.pageCount);
  const declaredTotal = hasTotal ? (first.totalRowCount ?? first.total) : null;
  const effectivePageSize = (hasTotal && !hasPageCount && firstRows.length > 0 && firstRows.length < declaredTotal)
    ? firstRows.length
    : pageSize;
  const declaredPages = hasPageCount
    ? first.pageCount
    : (hasTotal ? (declaredTotal === 0 ? 0 : Math.ceil(declaredTotal / effectivePageSize)) : null);

  if (hasTotal) {
    if (declaredTotal < 0 || declaredTotal > maxClasses) {
      throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课班级列表总数超出安全范围，已停止读取。");
    }
    if (declaredTotal === 0) {
      if (firstRows.length > 0) {
        throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课班级列表总数与记录不一致，已停止读取。");
      }
      return [];
    }
    if (declaredPages <= 0 || declaredPages > maxPages) {
      throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课班级列表分页范围异常，已停止读取。");
    }
  } else if (hasPageCount) {
    if (declaredPages < 0 || declaredPages > maxPages) {
      throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课班级列表分页范围异常，已停止读取。");
    }
    if (declaredPages === 0 && firstRows.length === 0) return [];
  }

  const classes = [];
  const seenIds = new Set();

  const ingestRows = rows => {
    for (const rawItem of rows) {
      const normalized = normalizeClassItem(rawItem);
      if (!normalized) throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课班级列表包含无效班级编号。");
      if (seenIds.has(normalized.classId)) {
        throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课班级列表分页出现重复班级编号，已停止翻页。");
      }
      seenIds.add(normalized.classId);
      classes.push(normalized);
      if (classes.length > maxClasses) {
        throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课班级数量超过安全上限，已停止翻页。");
      }
    }
  };

  ingestRows(firstRows);

  if (declaredPages !== null) {
    if (declaredPages > 1 && firstRows.length === 0) {
      throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课班级列表首页为空但声明多页，已停止翻页。");
    }
    for (let p = 2; p <= declaredPages; p++) {
      const next = await fetchPage(p);
      const nextRows = extractClassRows(next);
      if (!Array.isArray(nextRows)) {
        throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课班级列表翻页格式异常，已停止同步。");
      }
      validatePage(next, nextRows, p, first);
      if (hasTotal && (next?.totalRowCount ?? next?.total) !== declaredTotal) {
        throw new SyncError(STATUS.LAYOUT_CHANGED, "翻页期间 AI 好课班级总数发生变化，已停止同步。");
      }
      if (nextRows.length === 0) {
        throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课班级列表翻页出现缺页，已停止同步。");
      }
      ingestRows(nextRows);
    }
    if (hasTotal && classes.length !== declaredTotal) {
      throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课班级列表缺页或条目数量与总数不一致，已保留上次结果。");
    }
  } else if (firstRows.length >= pageSize) {
    // Fallback pagination when backend omits totalRowCount/pageCount: stop on short/empty page, guard against loops.
    let reachedEnd = false;
    for (let p = 2; p <= maxPages; p++) {
      const next = await fetchPage(p);
      const nextRows = extractClassRows(next);
      if (!Array.isArray(nextRows)) {
        throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课班级列表翻页格式异常，已停止同步。");
      }
      validatePage(next, nextRows, p, first);
      if (nextRows.length === 0) {
        reachedEnd = true;
        break;
      }
      ingestRows(nextRows);
      if (nextRows.length < pageSize) {
        reachedEnd = true;
        break;
      }
    }
    if (!reachedEnd) {
      throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课班级列表分页超过安全上限，已停止读取。");
    }
  }

  return classes;
}

function summarizeTasks(tasks) {
  let requiredCount = 0;
  let optionalCount = 0;
  let unknownRequirementCount = 0;
  let completedCount = 0;
  let incompleteCount = 0;
  let unknownCompletionCount = 0;
  let requiredIncompleteCount = 0;
  let withNormalDueCount = 0;
  let withoutDueCount = 0;
  let withLateDueCount = 0;

  for (const t of tasks) {
    if (t.requireFlag === 1) requiredCount++;
    else if (t.requireFlag === 0) optionalCount++;
    else unknownRequirementCount++;

    if (t.doneFlag === 1) completedCount++;
    else if (t.doneFlag === 0) incompleteCount++;
    else unknownCompletionCount++;

    if (t.requireFlag === 1 && t.doneFlag === 0) requiredIncompleteCount++;
    if (t.endTime) withNormalDueCount++;
    else withoutDueCount++;
    if (t.lateTime) withLateDueCount++;
  }

  return {
    total: tasks.length,
    requiredCount,
    optionalCount,
    unknownRequirementCount,
    completedCount,
    incompleteCount,
    unknownCompletionCount,
    requiredIncompleteCount,
    withNormalDueCount,
    withoutDueCount,
    withLateDueCount
  };
}

async function readAihaokeClassTasks(token, classInfo, options = {}) {
  const classId = toPositiveInt(classInfo?.classId ?? classInfo);
  if (!classId) {
    throw new SyncError(STATUS.LAYOUT_CHANGED, "无效的 AI 好课班级编号。");
  }
  const pageSize = toPositiveInt(options.pageSize) || 50;
  const maxPages = toPositiveInt(options.maxPages) || 60;
  const maxTasks = toPositiveInt(options.maxTasks) || 3000;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const courseOpts = { ...options, scope: "course" };

  let courseName = cleanSingleLine(String(classInfo?.name || ""), 160);
  if (!courseName) {
    try {
      const ci = await postAihaokeJson("/api/learn/task/queryClassInfo", { classId, version: 2 }, token, courseOpts);
      courseName = cleanSingleLine(String(ci?.instanceName || ci?.className || ""), 160);
    } catch (err) {
      if (err instanceof SyncError && [STATUS.AUTH_EXPIRED, AIHAOKE_STATUS.COURSE_LICENSE_EXPIRED, AIHAOKE_STATUS.PERMISSION_DENIED].includes(err.code)) {
        throw err;
      }
    }
  }
  if (!courseName) courseName = `AI好课 ${classId}`;

  const fetchPage = pageNo => postAihaokeJson("/api/learn/task/listTask", {
    classId,
    orderType: 0,
    page: { pageNo, pageSize },
    searchText: "",
    status: 0,
    taskTypes: [],
    requireFlag: null,
    exemptFlag: null
  }, token, courseOpts);

  const first = await fetchPage(1);
  if (!Array.isArray(first?.rowList) || !Number.isInteger(first.totalRowCount)) {
    throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课任务列表格式变化。");
  }
  validatePage(first, first.rowList, 1);
  const total = first.totalRowCount;
  const effectivePageSize = (!Number.isInteger(first.pageCount) && first.rowList.length > 0 && first.rowList.length < total)
    ? first.rowList.length
    : pageSize;
  const pages = Number.isInteger(first.pageCount)
    ? first.pageCount
    : (total === 0 ? 0 : Math.ceil(total / effectivePageSize));
  if (total < 0 || total > maxTasks || pages < 0 || pages > maxPages || (total > 0 && (!pages || first.pageNo !== 1))) {
    throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课任务分页范围异常，已保留上次结果。");
  }

  if (total === 0) {
    if (first.rowList.length > 0) {
      throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课任务总数与列表内容不一致，已保留上次结果。");
    }
    return {
      empty: true,
      pack: null,
      total: 0,
      classId,
      name: courseName,
      summary: summarizeTasks([]),
      pagination: { pageCount: 0, fetchedPages: 1, pageSize }
    };
  }

  const tasks = [];
  const seenIds = new Set();
  const collectRows = rows => {
    for (const row of rows) {
      const taskId = toPositiveInt(row?.taskId);
      if (row?.classId != null && toPositiveInt(row.classId) !== classId) {
        throw new SyncError(STATUS.LAYOUT_CHANGED, "任务与所请求的班级不一致，保留旧清单。");
      }
      const taskName = cleanSingleLine(String(row?.taskName || ""), 240);
      if (!taskId || !taskName) {
        throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课任务条目缺少有效编号或标题，已保留上次结果。");
      }
      if (seenIds.has(taskId)) {
        throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课任务清单出现重复任务编号，已保留上次成功结果。");
      }
      seenIds.add(taskId);

      const begin = normalizeBeijingTime(row.beginTime);
      const end = normalizeBeijingTime(row.endTime);
      const late = normalizeBeijingTime(row.lateTime);
      if (!begin.valid || !end.valid || !late.valid) {
        throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课任务时间格式异常，已保留上次结果。");
      }

      const requireFlag = normalizeFlag(row.requireFlag);
      const doneFlag = normalizeFlag(row.doneFlag);
      const taskType = row.taskType ?? null;

      tasks.push({
        taskId,
        taskName,
        cancelled: row.cancelled === true || row.canceled === true,
        beginTime: begin.value,
        endTime: end.value,
        lateTime: late.value,
        requireFlag,
        doneFlag,
        taskType,
        requirement: requireFlag === 1 ? "required" : requireFlag === 0 ? "optional" : "unknown",
        completion: doneFlag === 1 ? "completed" : doneFlag === 0 ? "incomplete" : "unknown",
        hasNormalDue: !!end.value,
        hasLateDue: !!late.value,
        lateExtendsDue: !!(end.ms && late.ms && late.ms > end.ms)
      });
    }
  };

  if (first.rowList.length === 0) {
    throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课任务首页为空但总数非零，已保留上次结果。");
  }
  collectRows(first.rowList);

  let fetchedPages = 1;
  for (let p = 2; p <= pages; p++) {
    const next = await fetchPage(p);
    if (!Array.isArray(next?.rowList) || next.pageNo !== p || next.totalRowCount !== total) {
      throw new SyncError(STATUS.LAYOUT_CHANGED, "翻页期间 AI 好课任务列表发生变化，已停止同步。");
    }
    validatePage(next, next.rowList, p, first);
    if (next.rowList.length === 0) {
      throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课任务翻页出现缺页，已保留上次成功结果。");
    }
    collectRows(next.rowList);
    fetchedPages = p;
  }

  if (tasks.length !== total || seenIds.size !== total) {
    throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课任务清单缺页或编号重复，已保留上次成功结果。");
  }

  const summary = summarizeTasks(tasks);
  return {
    empty: false,
    total,
    classId,
    name: courseName,
    summary,
    pagination: { pageCount: pages, fetchedPages, pageSize },
    pack: {
      provider: "learning",
      time: now,
      course: classId,
      instanceId: toPositiveInt(classInfo?.instanceId),
      canvasCourseId: toPositiveInt(classInfo?.canvasCourseId),
      name: courseName,
      className: cleanSingleLine(String(classInfo?.className || ""), 160),
      semester: cleanSingleLine(String(classInfo?.semester || ""), 60),
      total,
      summary,
      tasks
    }
  };
}

function extractBulletinRows(data) {
  if (Array.isArray(data?.rowList)) return data.rowList;
  if (Array.isArray(data?.bulletinList)) return data.bulletinList;
  if (Array.isArray(data?.list)) return data.list;
  return null;
}

function normalizeBulletinRow(row, meta) {
  if (row?.classId != null && toPositiveInt(row.classId) !== meta.classId) {
    throw new SyncError(STATUS.LAYOUT_CHANGED, "公告与所请求的班级不一致，保留旧清单。");
  }
  const rawId = row?.bulletinId ?? row?.id ?? row?.noticeId ?? row?.classBulletinId;
  let bulletinId = toPositiveInt(rawId);
  if (!bulletinId) {
    const strId = typeof rawId === "string" ? rawId.trim() : "";
    if (!strId || !/^[A-Za-z0-9_-]{1,64}$/.test(strId)) {
      throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课公告缺少有效编号，已保留上次结果。");
    }
    bulletinId = strId;
  }

  const rawTitle = row?.title ?? row?.bulletinTitle ?? row?.noticeTitle ?? row?.subject ?? "";
  const title = cleanSingleLine(String(rawTitle || ""), 240);
  const rawHtml = String(row?.content ?? row?.bulletinContent ?? row?.noticeContent ?? row?.message ?? row?.text ?? "");
  const text = plainBulletinText(rawHtml, 5500);
  if (!title && !text) {
    throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课公告同时缺少标题与正文，已保留上次结果。");
  }

  const published = normalizeBeijingTime(
    row?.publishTime ?? row?.publishedAt ?? row?.releaseTime ?? row?.createTime ?? row?.createdAt ?? row?.gmtCreate ?? null
  );
  const updated = normalizeBeijingTime(
    row?.updateTime ?? row?.updatedAt ?? row?.modifyTime ?? row?.gmtModified ?? null
  );
  if (!published.valid || !updated.valid) {
    throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课公告时间格式异常，已保留上次结果。");
  }

  const rawAttachments = row?.attachments ?? row?.attachmentList ?? row?.fileList ?? row?.files;
  const attachments = Array.isArray(rawAttachments)
    ? rawAttachments.length
    : (Number.isInteger(rawAttachments) && rawAttachments >= 0 ? rawAttachments : 0);
  const images = (rawHtml.match(/<img\b/gi) || []).length;

  const pinnedFlag = normalizeFlag(row?.topFlag ?? row?.isTop ?? row?.pinned);
  const readFlag = normalizeFlag(row?.readFlag ?? row?.isRead ?? row?.read);
  const author = cleanSingleLine(String(row?.creatorName ?? row?.authorName ?? row?.publisherName ?? row?.author ?? row?.createUserName ?? ""), 80);

  return {
    bulletinId,
    id: bulletinId,
    course: meta.classId,
    instanceId: meta.instanceId,
    canvasCourseId: meta.canvasCourseId,
    title: title || "（无标题公告）",
    text,
    publishedAt: published.value,
    updatedAt: updated.value,
    date: published.value || updated.value || null,
    author: author || null,
    pinned: pinnedFlag === 1,
    read: readFlag === 1 ? true : readFlag === 0 ? false : null,
    attachments,
    images,
    source: `${meta.courseName} · AI 好课公告`,
    url: `${AIHAOKE_ORIGIN}/student/course/${meta.classId}/bulletin`
  };
}

// Paginated reader for /api/learn/bulletin/queryClassBulletin with strict integrity checks.
async function readAihaokeBulletins(token, classInfo, options = {}) {
  const classId = toPositiveInt(classInfo?.classId ?? classInfo);
  if (!classId) {
    throw new SyncError(STATUS.LAYOUT_CHANGED, "无效的 AI 好课班级编号。");
  }
  const instanceId = toPositiveInt(classInfo?.instanceId);
  const canvasCourseId = toPositiveInt(classInfo?.canvasCourseId);
  const courseName = cleanSingleLine(String(classInfo?.name || ""), 160) || `AI好课 ${classId}`;
  const className = cleanSingleLine(String(classInfo?.className || ""), 160);
  const semester = cleanSingleLine(String(classInfo?.semester || ""), 60);
  const pageSize = toPositiveInt(options.bulletinPageSize ?? options.pageSize) || 50;
  const maxPages = toPositiveInt(options.bulletinMaxPages ?? options.maxPages) || 40;
  const maxBulletins = toPositiveInt(options.maxBulletins) || 2000;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const courseOpts = { ...options, scope: "course" };

  const fetchPage = pageNo => postAihaokeJson("/api/learn/bulletin/queryClassBulletin", {
    classId,
    ...(instanceId ? { instanceId } : {}),
    page: { pageNo, pageSize }
  }, token, courseOpts);

  const first = await fetchPage(1);
  const firstRows = extractBulletinRows(first);
  const total = Number.isInteger(first?.totalRowCount)
    ? first.totalRowCount
    : (Number.isInteger(first?.total) ? first.total : null);
  if (!Array.isArray(firstRows) || total === null) {
    throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课公告列表格式变化。");
  }

  validatePage(first, firstRows, 1);
  const effectivePageSize = (!Number.isInteger(first.pageCount) && firstRows.length > 0 && firstRows.length < total)
    ? firstRows.length
    : pageSize;
  const pages = Number.isInteger(first.pageCount)
    ? first.pageCount
    : (total === 0 ? 0 : Math.ceil(total / effectivePageSize));
  if (total < 0 || total > maxBulletins || pages < 0 || pages > maxPages ||
      (total > 0 && (!pages || (first.pageNo !== undefined && first.pageNo !== 1)))) {
    throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课公告分页范围异常，已保留上次结果。");
  }

  if (total === 0) {
    if (firstRows.length > 0) {
      throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课公告总数与列表内容不一致，已保留上次结果。");
    }
    return {
      empty: true,
      total: 0,
      classId,
      name: courseName,
      rows: [],
      bulletins: [],
      pagination: { pageCount: 0, fetchedPages: 1, pageSize },
      pack: {
        provider: "learning-bulletin",
        time: now,
        course: classId,
        instanceId,
        canvasCourseId,
        name: courseName,
        className,
        semester,
        total: 0,
        bulletins: []
      }
    };
  }

  if (firstRows.length === 0) {
    throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课公告首页为空但总数非零，已保留上次结果。");
  }

  const meta = { classId, instanceId, canvasCourseId, courseName };
  const bulletins = [];
  const seenIds = new Set();
  const collectRows = rows => {
    for (const row of rows) {
      const normalized = normalizeBulletinRow(row, meta);
      const idKey = String(normalized.bulletinId);
      if (seenIds.has(idKey)) {
        throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课公告清单出现重复编号，已保留上次成功结果。");
      }
      seenIds.add(idKey);
      bulletins.push(normalized);
    }
  };

  collectRows(firstRows);

  let fetchedPages = 1;
  for (let p = 2; p <= pages; p++) {
    const next = await fetchPage(p);
    const nextRows = extractBulletinRows(next);
    const nextTotal = Number.isInteger(next?.totalRowCount)
      ? next.totalRowCount
      : (Number.isInteger(next?.total) ? next.total : null);
    if (!Array.isArray(nextRows) || (next?.pageNo !== undefined && next.pageNo !== p) || nextTotal !== total) {
      throw new SyncError(STATUS.LAYOUT_CHANGED, "翻页期间 AI 好课公告列表发生变化，已停止同步。");
    }
    if (nextRows.length === 0) {
      throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课公告翻页出现缺页，已保留上次成功结果。");
    }
    validatePage(next, nextRows, p, first);
    collectRows(nextRows);
    fetchedPages = p;
  }

  if (bulletins.length !== total || seenIds.size !== total) {
    throw new SyncError(STATUS.LAYOUT_CHANGED, "AI 好课公告清单缺页或编号重复，已保留上次成功结果。");
  }

  return {
    empty: false,
    total,
    classId,
    name: courseName,
    rows: bulletins,
    bulletins,
    pagination: { pageCount: pages, fetchedPages, pageSize },
    pack: {
      provider: "learning-bulletin",
      time: now,
      course: classId,
      instanceId,
      canvasCourseId,
      name: courseName,
      className,
      semester,
      total,
      bulletins
    }
  };
}

// --- Evidence-based Canvas course <-> AI 好课 class matching ---

function normalizeCourseTitleForHint(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/（[^）]*）|\([^)]*\)|【[^】]*】|\[[^\]]*\]/g, "")
    .replace(/(?:上|下|i{1,3}|iv|[1-4]|第?[一二三四]学期)$/i, "")
    .replace(/[\s·._-]+/g, "")
    .trim();
}

function normalizeSemesterKey(sem) {
  const s = String(sem || "").trim();
  if (!s) return "";
  const m = s.match(/(20\d{2})\s*[-–—~]\s*(20\d{2})\D*([123春夏秋冬])/);
  if (m) {
    const termMap = { "1": "1", "秋": "1", "2": "2", "春": "2", "3": "3", "夏": "3", "冬": "3" };
    return `${m[1]}-${m[2]}-${termMap[m[3]] || m[3]}`;
  }
  return s.toLowerCase().replace(/\s+/g, "");
}

function semestersConflict(canvasSem, aiSem) {
  const a = normalizeSemesterKey(canvasSem);
  const b = normalizeSemesterKey(aiSem);
  return Boolean(a && b && a !== b);
}

function normalizeDiscoveryInput(options = {}) {
  const full = Array.isArray(options.discovered) && options.discovered.length > 0 ? options.discovered : null;
  if (full) {
    const hasEntryDetail = full.some(d => Array.isArray(d?.entries));
    return {
      mode: hasEntryDetail ? "full" : "summary_only",
      records: full
    };
  }

  const cache = options.mappingCache;
  if (cache && Array.isArray(cache.discovered) && cache.discovered.length > 0) {
    return {
      mode: "cached",
      records: cache.discovered
    };
  }

  const summary = Array.isArray(options.discoverySummary) && options.discoverySummary.length > 0
    ? options.discoverySummary
    : null;
  if (summary) {
    const hasEntryDetail = summary.some(d => Array.isArray(d?.entries));
    return {
      mode: hasEntryDetail ? "full" : "summary_only",
      records: summary
    };
  }

  return { mode: "none", records: [] };
}

function matchCanvasCoursesToAihaokeClasses({ canvasCourses = [], discovered = null, discoverySummary = null, classes = [], mappingCache = null } = {}) {
  const { mode: discoveryMode, records: discoveryRecords } = normalizeDiscoveryInput({
    discovered,
    discoverySummary,
    mappingCache
  });

  const discoveryByCanvasId = new Map();
  for (const rec of discoveryRecords) {
    const cid = toPositiveInt(rec?.canvasCourseId);
    if (cid) discoveryByCanvasId.set(cid, rec);
  }

  // Union of supplied canvasCourses and discovery records.
  // When reusing a mappingCache with an explicit current canvasCourses list, do not re-inject dropped courses;
  // instead mark needsRediscovery if the course roster changed.
  const courseList = [];
  const seenCanvasIds = new Set();
  for (const c of canvasCourses) {
    const id = toPositiveInt(c?.id ?? c?.canvasCourseId);
    if (!id || seenCanvasIds.has(id)) continue;
    seenCanvasIds.add(id);
    courseList.push({
      id,
      name: cleanSingleLine(String(c?.name || c?.canvasCourseName || ""), 160),
      courseCode: cleanSingleLine(String(c?.courseCode || c?.course_code || ""), 80),
      semester: cleanSingleLine(String(c?.semester || c?.term || ""), 60)
    });
  }
  let cachedCourseSetDrifted = false;
  for (const rec of discoveryRecords) {
    const id = toPositiveInt(rec?.canvasCourseId);
    if (!id || seenCanvasIds.has(id)) continue;
    if (discoveryMode === "cached" && canvasCourses.length > 0) {
      cachedCourseSetDrifted = true;
      continue;
    }
    seenCanvasIds.add(id);
    courseList.push({
      id,
      name: cleanSingleLine(String(rec?.canvasCourseName || ""), 160),
      courseCode: cleanSingleLine(String(rec?.canvasCourseCode || ""), 80),
      semester: cleanSingleLine(String(rec?.canvasSemester || ""), 60)
    });
  }

  const classById = new Map(classes.map(c => [c.classId, c]));
  const classesByParentId = new Map();
  const classesByInstanceId = new Map();
  const classesByCourseId = new Map();
  const classesByCourseCode = new Map();
  const pushMap = (map, key, cls) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(cls);
  };
  for (const cls of classes) {
    if (cls.parentClassId) pushMap(classesByParentId, cls.parentClassId, cls);
    if (cls.instanceId) pushMap(classesByInstanceId, cls.instanceId, cls);
    if (cls.courseId) pushMap(classesByCourseId, cls.courseId, cls);
    if (cls.courseCode) pushMap(classesByCourseCode, cls.courseCode.toUpperCase(), cls);
  }

  const provisional = [];
  let needsRediscovery = discoveryMode === "none" || discoveryMode === "summary_only" || cachedCourseSetDrifted;
  const knownClasses = new Set(mappingCache?.aiClassIds || []);
  if (discoveryMode === "cached" && knownClasses.size &&
      (knownClasses.size !== classes.length || classes.some(c => !knownClasses.has(c.classId)))) needsRediscovery = true;

  for (const course of courseList) {
    const rec = discoveryByCanvasId.get(course.id) || null;
    if (!rec) {
      needsRediscovery = true;
      provisional.push({
        canvasCourseId: course.id,
        canvasCourseName: course.name,
        sisCourseId: null,
        discoveryStatus: AIHAOKE_STATUS.DISCOVERY_NOT_RUN,
        discoveryReason: "本轮未对该课程执行 Canvas LTI 发现。",
        mappingStatus: AIHAOKE_STATUS.DISCOVERY_NOT_RUN,
        matchBasis: "none",
        verificationNotes: [],
        aiClassId: null,
        candidateClassIds: [],
        discoveredEntries: [],
        reason: "未执行 AI 好课发现，无法确认该 Canvas 课程是否开通或对应哪个班级。"
      });
      continue;
    }

    const recStatus = rec.status || (rec.hasAihaoke ? "enabled" : AIHAOKE_STATUS.NOT_ENABLED);
    const sisCourseId = rec.sisCourseId ? String(rec.sisCourseId).trim() : null;
    const entries = Array.isArray(rec.entries) ? rec.entries : null;
    const sanitizedEntries = (entries || []).map(e => ({
      name: cleanSingleLine(String(e?.name || ""), 160),
      courseParam: e?.courseParam ? String(e.courseParam).trim() : null,
      classParam: e?.classParam ? String(e.classParam).trim() : null,
      instanceParam: e?.instanceParam ? String(e.instanceParam).trim() : null,
      semester: cleanSingleLine(String(e?.semester || ""), 60)
    }));

    if (recStatus === AIHAOKE_STATUS.NOT_ENABLED && !rec.hasAihaoke) {
      provisional.push({
        canvasCourseId: course.id,
        canvasCourseName: course.name,
        sisCourseId,
        discoveryStatus: AIHAOKE_STATUS.NOT_ENABLED,
        discoveryReason: null,
        mappingStatus: AIHAOKE_STATUS.NOT_ENABLED,
        matchBasis: "lti_confirmed_not_enabled",
        verificationNotes: [],
        aiClassId: null,
        candidateClassIds: [],
        discoveredEntries: [],
        reason: null
      });
      continue;
    }

    if (recStatus === AIHAOKE_STATUS.NO_SIS_ID) {
      provisional.push({
        canvasCourseId: course.id,
        canvasCourseName: course.name,
        sisCourseId: null,
        discoveryStatus: AIHAOKE_STATUS.NO_SIS_ID,
        discoveryReason: rec.reason || "LTI 缺少 course_sis_id，无法确认是否开通。",
        mappingStatus: AIHAOKE_STATUS.NEEDS_VERIFICATION,
        matchBasis: "none",
        verificationNotes: ["LTI 未返回 course_sis_id"],
        aiClassId: null,
        candidateClassIds: [],
        discoveredEntries: [],
        reason: rec.reason || "LTI 未返回 course_sis_id，待核实是否开通 AI 好课。"
      });
      continue;
    }

    if (recStatus !== "enabled" && !rec.hasAihaoke) {
      needsRediscovery = true;
      provisional.push({
        canvasCourseId: course.id,
        canvasCourseName: course.name,
        sisCourseId,
        discoveryStatus: recStatus,
        discoveryReason: rec.reason || "Canvas LTI 发现失败。",
        mappingStatus: "discovery_failed",
        matchBasis: "none",
        verificationNotes: [],
        aiClassId: null,
        candidateClassIds: [],
        discoveredEntries: [],
        reason: rec.reason || `AI 好课发现失败（${recStatus}），不能判定为未开通。`
      });
      continue;
    }

    // Course has AI 好课 enabled according to discovery!
    // Case A: summary_only (sync.cjs passed discoverySummary without entries)
    if (!entries || entries.length === 0) {
      needsRediscovery = true;
      const targetKey = normalizeCourseTitleForHint(course.name);
      const nameHints = targetKey
        ? classes.filter(cls => {
            const k1 = normalizeCourseTitleForHint(cls.instanceName || cls.name);
            const k2 = normalizeCourseTitleForHint(cls.className);
            return (k1 && (k1 === targetKey || k1.includes(targetKey) || targetKey.includes(k1))) ||
              (k2 && (k2 === targetKey || k2.includes(targetKey)));
          })
        : [];
      const candidateClassIds = nameHints.map(c => c.classId);
      const isAmbiguous = candidateClassIds.length > 1;
      provisional.push({
        canvasCourseId: course.id,
        canvasCourseName: course.name,
        sisCourseId,
        discoveryStatus: "enabled",
        discoveryReason: null,
        mappingStatus: isAmbiguous ? AIHAOKE_STATUS.AMBIGUOUS_MAPPING : AIHAOKE_STATUS.NEEDS_VERIFICATION,
        matchBasis: isAmbiguous ? "summary_name_ambiguous" : (candidateClassIds.length === 1 ? "summary_name_hint" : "summary_without_entries"),
        verificationNotes: ["仅收到发现摘要，缺少 LTI 入口班级编号（entries），按待核对处理，不自动绑定。"],
        aiClassId: null,
        candidateClassIds,
        discoveredEntries: [],
        reason: isAmbiguous
          ? `发现摘要缺少 entries，且存在 ${candidateClassIds.length} 个同名候选班级（${candidateClassIds.join(", ")}），拒绝盲选。`
          : "仅收到发现摘要（缺少 entries 班级编号），映射证据不足，标为待核对。"
      });
      continue;
    }

    // Case B: Full discovery entries available -> match by authoritative IDs first!
    const exactClassHits = new Map(); // classId -> { cls, basis, entry, explicitClassParamMismatch }
    const instanceHits = new Map();   // classId -> { cls, basis, entry, explicitClassParamMismatch }

    for (const entry of sanitizedEntries) {
      const classParamId = toPositiveInt(entry.classParam);
      const instanceParamId = toPositiveInt(entry.instanceParam);
      const courseParamId = toPositiveInt(entry.courseParam);

      if (classParamId) {
        if (classById.has(classParamId)) {
          exactClassHits.set(classParamId, { cls: classById.get(classParamId), basis: "lti_class_id", entry, explicitClassParamMismatch: null });
        } else if (classesByParentId.has(classParamId)) {
          for (const cls of classesByParentId.get(classParamId)) {
            exactClassHits.set(cls.classId, { cls, basis: "lti_parent_class_id", entry, explicitClassParamMismatch: null });
          }
        }
      }

      // Check instanceParam / courseParam when exact classId didn't match or classParam absent
      if (exactClassHits.size === 0) {
        const probeIds = [instanceParamId, courseParamId].filter(Boolean);
        for (const pid of probeIds) {
          if (!classParamId && classById.has(pid)) {
            instanceHits.set(pid, { cls: classById.get(pid), basis: "lti_course_param_class_id", entry, explicitClassParamMismatch: null });
          }
          if (classesByInstanceId.has(pid)) {
            for (const cls of classesByInstanceId.get(pid)) {
              instanceHits.set(cls.classId, {
                cls,
                basis: "lti_instance_id",
                entry,
                explicitClassParamMismatch: classParamId && classParamId !== cls.classId ? classParamId : null
              });
            }
          }
          if (classesByCourseId.has(pid)) {
            for (const cls of classesByCourseId.get(pid)) {
              instanceHits.set(cls.classId, {
                cls,
                basis: "lti_course_id",
                entry,
                explicitClassParamMismatch: classParamId && classParamId !== cls.classId ? classParamId : null
              });
            }
          }
        }
      }
    }

    // Fallback ID evidence: SIS course code exact match (when AI class exposes courseCode)
    const sisHits = new Map();
    if (exactClassHits.size === 0 && instanceHits.size === 0) {
      for (const codeCandidate of [sisCourseId, course.courseCode].filter(Boolean)) {
        const hits = classesByCourseCode.get(String(codeCandidate).toUpperCase()) || [];
        for (const cls of hits) {
          const explicitMismatch = sanitizedEntries.map(e => toPositiveInt(e.classParam)).find(Boolean) || null;
          sisHits.set(cls.classId, {
            cls,
            basis: "sis_course_code",
            entry: sanitizedEntries[0],
            explicitClassParamMismatch: explicitMismatch && explicitMismatch !== cls.classId ? explicitMismatch : null
          });
        }
      }
    }

    const pool = exactClassHits.size > 0
      ? [...exactClassHits.values()]
      : (instanceHits.size > 0 ? [...instanceHits.values()] : [...sisHits.values()]);

    const term = course.semester || rec.canvasSemester || "";
    const candidates = pool.length <= 1 ? pool : pool.filter(h => {
      const expected = term || h.entry?.semester;
      return expected && normalizeSemesterKey(expected) === normalizeSemesterKey(h.cls.semester);
    });
    if (candidates.length === 1) {
      const hit = candidates[0];
      const basisPrefix = discoveryMode === "cached" ? "cached_" : "";
      const notes = [];
      const expectedSem = term || hit.entry?.semester || "";
      let mappingStatus = "matched";
      let reason = null;

      if (hit.explicitClassParamMismatch) {
        mappingStatus = AIHAOKE_STATUS.NEEDS_VERIFICATION;
        notes.push(`LTI 入口声明 class=${hit.explicitClassParamMismatch} 未在学生班级中直接命中，按课程实例仅找到班级 ${hit.cls.classId}，待核对`);
        reason = `LTI 指定的班级号（${hit.explicitClassParamMismatch}）与学生班级号（${hit.cls.classId}）不一致，暂标待核对以防错班。`;
      }
      if (semestersConflict(expectedSem, hit.cls.semester) || semestersConflict(term, hit.entry?.semester)) {
        mappingStatus = AIHAOKE_STATUS.NEEDS_VERIFICATION;
        notes.push(`学期不一致：Canvas(${term}) / 入口(${hit.entry?.semester || ""}) vs AI好课(${hit.cls.semester})`);
        reason = reason || `编号命中班级 ${hit.cls.classId}，但学期核实不一致，标为待核对。`;
      } else if (expectedSem && hit.cls.semester) {
        notes.push(`学期核实一致（${hit.cls.semester}）`);
      }

      provisional.push({
        canvasCourseId: course.id,
        canvasCourseName: course.name,
        sisCourseId,
        discoveryStatus: "enabled",
        discoveryReason: null,
        mappingStatus,
        matchBasis: basisPrefix + hit.basis + (hit.explicitClassParamMismatch ? "_class_mismatch" : pool.length > 1 ? "_semester" : ""),
        verificationNotes: notes,
        aiClassId: mappingStatus === "matched" ? hit.cls.classId : null,
        candidateClassIds: pool.map(h => h.cls.classId),
        discoveredEntries: sanitizedEntries,
        reason
      });
    } else if (pool.length > 1) {
      const candidateIds = pool.map(h => h.cls.classId);
      provisional.push({
        canvasCourseId: course.id,
        canvasCourseName: course.name,
        sisCourseId,
        discoveryStatus: "enabled",
        discoveryReason: null,
        mappingStatus: AIHAOKE_STATUS.AMBIGUOUS_MAPPING,
        matchBasis: "multiple_id_candidates",
        verificationNotes: [`编号命中 ${candidateIds.length} 个候选班级，无法唯一区分`],
        aiClassId: null,
        candidateClassIds: candidateIds,
        discoveredEntries: sanitizedEntries,
        reason: `存在多个同名或同实例候选班级（${candidateIds.join(", ")}），拒绝盲选第一个。`
      });
    } else {
      // Enabled in Canvas discovery, but discovered IDs were not found in listMyAihaokeClasses
      const hintIds = sanitizedEntries
        .map(e => e.classParam || e.instanceParam || e.courseParam)
        .filter(Boolean);
      provisional.push({
        canvasCourseId: course.id,
        canvasCourseName: course.name,
        sisCourseId,
        discoveryStatus: "enabled",
        discoveryReason: null,
        mappingStatus: AIHAOKE_STATUS.UNMATCHED,
        matchBasis: "discovered_not_in_my_classes",
        verificationNotes: hintIds.length ? [`发现参数 ${hintIds.join("/")} 未出现在当前学生 AI 班级列表中`] : ["发现入口缺少可匹配编号"],
        aiClassId: null,
        candidateClassIds: [],
        discoveredEntries: sanitizedEntries,
        reason: hintIds.length
          ? `Canvas 已发现 AI 好课入口（编号 ${hintIds.join("/")}），但未在学生当前 AI 班级列表中找到对应班级。`
          : "Canvas 已发现 AI 好课入口，但入口缺少可核验的班级/课程编号。"
      });
    }
  }

  // Conflict check: if two different Canvas courses claimed the same aiClassId, downgrade both to ambiguous_mapping!
  const claimsByClassId = new Map();
  for (const row of provisional) {
    if (row.aiClassId && (row.mappingStatus === "matched" || row.mappingStatus === AIHAOKE_STATUS.NEEDS_VERIFICATION)) {
      if (!claimsByClassId.has(row.aiClassId)) claimsByClassId.set(row.aiClassId, []);
      claimsByClassId.get(row.aiClassId).push(row);
    }
  }
  for (const [cid, claimants] of claimsByClassId.entries()) {
    if (claimants.length > 1) {
      const conflictIds = claimants.map(c => c.canvasCourseId);
      for (const row of claimants) {
        row.mappingStatus = AIHAOKE_STATUS.AMBIGUOUS_MAPPING;
        row.matchBasis = "shared_ai_class_conflict";
        row.verificationNotes.push(`AI 班级 ${cid} 同时被多门 Canvas 课程命中（${conflictIds.join(", ")}）`);
        row.reason = `AI 班级 ${cid} 与多门 Canvas 课程存在冲突（${conflictIds.join(", ")}），拒绝盲目绑定。`;
        row.aiClassId = null;
        if (!row.candidateClassIds.includes(cid)) row.candidateClassIds.push(cid);
      }
    }
  }

  // Build reverse index from AI classId -> Canvas course mapping
  const classToCanvas = new Map();
  const candidateCanvasByClassId = new Map();
  for (const row of provisional) {
    if (row.aiClassId && row.mappingStatus === "matched") {
      classToCanvas.set(row.aiClassId, {
        canvasCourseId: row.canvasCourseId,
        canvasCourseName: row.canvasCourseName,
        mappingStatus: row.mappingStatus,
        matchBasis: row.matchBasis,
        verificationNotes: row.verificationNotes
      });
    } else if (row.aiClassId && row.mappingStatus === AIHAOKE_STATUS.NEEDS_VERIFICATION) {
      // Semester conflict: do NOT hard-bind canvasCourseId; record as candidate for verification
      if (!candidateCanvasByClassId.has(row.aiClassId)) candidateCanvasByClassId.set(row.aiClassId, []);
      candidateCanvasByClassId.get(row.aiClassId).push(row);
    }
    for (const candClassId of row.candidateClassIds) {
      if (!candidateCanvasByClassId.has(candClassId)) candidateCanvasByClassId.set(candClassId, []);
      const list = candidateCanvasByClassId.get(candClassId);
      if (!list.includes(row)) list.push(row);
    }
  }

  // Preserve ALL unmatched AI classes (still collected in full!)
  const unmatchedClasses = [];
  for (const cls of classes) {
    if (classToCanvas.has(cls.classId)) continue;
    const candidates = candidateCanvasByClassId.get(cls.classId) || [];
    let status = AIHAOKE_STATUS.UNMATCHED;
    let reason = "该 AI 好课班级未能唯一对应到已发现的 Canvas 课程（仍按已授权班级照常读取）。";

    if (discoveryMode === "none") {
      status = AIHAOKE_STATUS.DISCOVERY_NOT_RUN;
      reason = "未执行 Canvas LTI 发现，暂无法确认该 AI 班级所属 Canvas 课程（已照常读取）。";
    } else if (candidates.some(c => c.mappingStatus === AIHAOKE_STATUS.AMBIGUOUS_MAPPING)) {
      status = AIHAOKE_STATUS.AMBIGUOUS_MAPPING;
      reason = `该 AI 班级处于多班冲突候选中（Canvas 课程 ${candidates.map(c => c.canvasCourseId).join(", ")}），拒绝盲选（已照常读取）。`;
    } else if (candidates.some(c => c.mappingStatus === AIHAOKE_STATUS.NEEDS_VERIFICATION)) {
      status = AIHAOKE_STATUS.NEEDS_VERIFICATION;
      reason = discoveryMode === "summary_only"
        ? "仅收到发现摘要（缺少 entries 编号），该 AI 班级归属待核对（已照常读取）。"
        : "该 AI 班级与 Canvas 课程存在待核实项（如学期不一致），暂不硬绑定（已照常读取）。";
    } else if (discoveryMode === "cached" && !knownClasses.has(cls.classId)) {
      needsRediscovery = true;
      reason = "发现新增 AI 好课班级，不在已有映射缓存中，建议重跑 Canvas LTI 发现（已照常读取）。";
    }

    unmatchedClasses.push({
      aiCourseId: cls.classId,
      aiInstanceId: cls.instanceId,
      courseName: cls.name,
      className: cls.className,
      semester: cls.semester,
      mappingStatus: status,
      candidateCanvasCourseIds: candidates.map(c => c.canvasCourseId),
      reason
    });
  }

  return {
    discoveryMode,
    needsRediscovery,
    canvasCoverage: provisional,
    classToCanvas,
    unmatchedClasses
  };
}

function buildMappingSnapshot(discovered, classes, now = Date.now()) {
  if (!Array.isArray(discovered) || discovered.length === 0) return null;
  const hasFullEntries = discovered.some(d => Array.isArray(d?.entries));
  if (!hasFullEntries) return null;
  return {
    version: 1,
    verifiedAt: now,
    canvasCourseIds: discovered.map(d => toPositiveInt(d?.canvasCourseId)).filter(Boolean).sort((a, b) => a - b),
    aiClassIds: (classes || []).map(c => toPositiveInt(c?.classId)).filter(Boolean).sort((a, b) => a - b),
    discovered: discovered.map(d => ({
      canvasCourseId: toPositiveInt(d?.canvasCourseId),
      canvasCourseName: cleanSingleLine(String(d?.canvasCourseName || ""), 160),
      canvasCourseCode: d?.canvasCourseCode ? cleanSingleLine(String(d.canvasCourseCode), 80) : null,
      canvasSemester: d?.canvasSemester ? cleanSingleLine(String(d.canvasSemester), 60) : null,
      sisCourseId: d?.sisCourseId ? String(d.sisCourseId).trim() : null,
      hasAihaoke: !!d?.hasAihaoke,
      status: d?.status || (d?.hasAihaoke ? "enabled" : AIHAOKE_STATUS.NOT_ENABLED),
      reason: d?.reason || null,
      entries: Array.isArray(d?.entries)
        ? d.entries.map(e => ({
            name: cleanSingleLine(String(e?.name || ""), 160),
            courseParam: e?.courseParam ? String(e.courseParam).trim() : null,
            classParam: e?.classParam ? String(e.classParam).trim() : null,
            instanceParam: e?.instanceParam ? String(e.instanceParam).trim() : null,
            semester: e?.semester ? cleanSingleLine(String(e.semester), 60) : null
          }))
        : []
    }))
  };
}

function deriveCourseCoverageStatus(taskStatus, bulletinStatus, includeBulletins) {
  if (taskStatus === STATUS.AUTH_EXPIRED || bulletinStatus === STATUS.AUTH_EXPIRED) {
    return STATUS.AUTH_EXPIRED;
  }
  const taskOk = taskStatus === STATUS.OK || taskStatus === AIHAOKE_STATUS.EMPTY;
  if (!includeBulletins || bulletinStatus === AIHAOKE_STATUS.SKIPPED) {
    return taskStatus;
  }
  const bulletinOk = bulletinStatus === STATUS.OK || bulletinStatus === AIHAOKE_STATUS.EMPTY;
  if (taskOk && bulletinOk) {
    return (taskStatus === AIHAOKE_STATUS.EMPTY && bulletinStatus === AIHAOKE_STATUS.EMPTY)
      ? AIHAOKE_STATUS.EMPTY
      : STATUS.OK;
  }
  if (taskOk || bulletinOk) {
    return STATUS.PARTIAL;
  }
  return taskStatus;
}

async function collectAllAihaokeHttp(options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const includeBulletins = options.includeBulletins !== false;
  const classDelayMs = Number.isFinite(options.classDelayMs) ? Math.max(0, options.classDelayMs) : 0;

  const session = await ensureAihaokeSession(options);
  const secrets = collectOptionSecrets(options, [session.token, session.ticket]);
  const classes = await listMyAihaokeClasses(session.token, options);

  const canvasCourses = Array.isArray(options.canvasCourses)
    ? options.canvasCourses
    : (Array.isArray(options.canvasResult?.courses) ? options.canvasResult.courses : []);

  let discovered = Array.isArray(options.discovered) && options.discovered.length > 0 ? options.discovered : null;
  if (!discovered && options.autoDiscover === true && options.canvasToken && canvasCourses.length > 0) {
    try {
      discovered = await discoverAihaokeViaCanvas({
        ...options,
        canvasToken: options.canvasToken,
        courses: canvasCourses
      });
    } catch (err) {
      const classified = classifyError(err, STATUS.ERROR);
      const safeReason = redactSecrets(classified.reason, secrets).slice(0, 200);
      discovered = canvasCourses
        .map(c => ({
          canvasCourseId: toPositiveInt(c?.id ?? c?.canvasCourseId),
          canvasCourseName: cleanSingleLine(String(c?.name || c?.canvasCourseName || ""), 160),
          sisCourseId: null,
          hasAihaoke: false,
          status: classified.code,
          reason: safeReason,
          entries: []
        }))
        .filter(d => d.canvasCourseId);
    }
  }

  const matching = matchCanvasCoursesToAihaokeClasses({
    canvasCourses,
    discovered,
    discoverySummary: options.discoverySummary,
    classes,
    mappingCache: options.mappingCache
  });

  const packs = [];
  const bulletinPacks = [];
  const courses = [];
  const courseResultByClassId = new Map();

  let accountAuthExpired = false;
  let accountAuthReason = null;

  for (let idx = 0; idx < classes.length; idx++) {
    const cls = classes[idx];
    if (idx > 0 && classDelayMs > 0 && !accountAuthExpired) await sleep(classDelayMs);

    const mapped = matching.classToCanvas.get(cls.classId) || null;
    const unmatchedEntry = mapped ? null : matching.unmatchedClasses.find(u => u.aiCourseId === cls.classId) || null;
    const enrichedClass = {
      ...cls,
      canvasCourseId: mapped ? mapped.canvasCourseId : null
    };

    let taskStatus = STATUS.ERROR;
    let totalTasks = 0;
    let taskReason = null;
    let taskApiCode = null;
    let taskSummary = null;
    let taskPagination = null;
    let taskPackKey = null;

    let bulletinStatus = includeBulletins ? STATUS.ERROR : AIHAOKE_STATUS.SKIPPED;
    let totalBulletins = 0;
    let bulletinReason = null;
    let bulletinApiCode = null;
    let bulletinPagination = null;
    let bulletinPackKey = null;

    if (accountAuthExpired) {
      taskStatus = STATUS.AUTH_EXPIRED;
      taskReason = accountAuthReason || "AI 好课认证已失效，已跳过剩余班级请求并保留旧数据。";
      if (includeBulletins) {
        bulletinStatus = STATUS.AUTH_EXPIRED;
        bulletinReason = taskReason;
      }
    } else {
      // 1. Read Learning Tasks (isolated per class)
      try {
        const res = await readAihaokeClassTasks(session.token, enrichedClass, { ...options, now });
        taskSummary = res.summary;
        taskPagination = res.pagination;
        totalTasks = res.total;
        if (res.empty) {
          taskStatus = AIHAOKE_STATUS.EMPTY;
        } else {
          taskStatus = STATUS.OK;
          taskPackKey = "learning-" + cls.classId;
          packs.push({
            key: taskPackKey,
            aiCourseId: cls.classId,
            canvasCourseId: enrichedClass.canvasCourseId,
            courseName: res.name,
            pack: res.pack
          });
        }
      } catch (err) {
        const classified = classifyError(err, STATUS.ERROR);
        taskStatus = classified.code;
        taskReason = redactSecrets(classified.reason, secrets).slice(0, 220);
        taskApiCode = classified.detail?.apiCode ?? null;
        if (taskStatus === STATUS.AUTH_EXPIRED) {
          accountAuthExpired = true;
          accountAuthReason = taskReason;
        }
      }

      // 2. Read Bulletins (isolated from task result; still runs even if tasks are empty or failed, unless account auth expired)
      if (includeBulletins) {
        if (accountAuthExpired) {
          bulletinStatus = STATUS.AUTH_EXPIRED;
          bulletinReason = accountAuthReason;
        } else {
          try {
            const bRes = await readAihaokeBulletins(session.token, enrichedClass, { ...options, now });
            bulletinPagination = bRes.pagination;
            totalBulletins = bRes.total;
            if (bRes.empty) {
              bulletinStatus = AIHAOKE_STATUS.EMPTY;
            } else {
              bulletinStatus = STATUS.OK;
              bulletinPackKey = "learning-bulletin-" + cls.classId;
              bulletinPacks.push({
                key: bulletinPackKey,
                aiCourseId: cls.classId,
                canvasCourseId: enrichedClass.canvasCourseId,
                courseName: bRes.name,
                total: bRes.total,
                pack: bRes.pack
              });
            }
          } catch (err) {
            const classified = classifyError(err, STATUS.ERROR);
            bulletinStatus = classified.code;
            bulletinReason = redactSecrets(classified.reason, secrets).slice(0, 220);
            bulletinApiCode = classified.detail?.apiCode ?? null;
            if (bulletinStatus === STATUS.AUTH_EXPIRED) {
              accountAuthExpired = true;
              accountAuthReason = bulletinReason;
            }
          }
        }
      }
    }

    const keepPreviousTasks = taskStatus !== STATUS.OK && taskStatus !== AIHAOKE_STATUS.EMPTY;
    const keepPreviousBulletins = includeBulletins &&
      bulletinStatus !== STATUS.OK &&
      bulletinStatus !== AIHAOKE_STATUS.EMPTY &&
      bulletinStatus !== AIHAOKE_STATUS.SKIPPED;

    const coverageStatus = deriveCourseCoverageStatus(taskStatus, bulletinStatus, includeBulletins);
    // Backwards-compatible primary status for current collector/sync.cjs:
    // reflects task outcome, while immediately escalating true account auth_expired from either channel.
    const compatStatus = (taskStatus === STATUS.AUTH_EXPIRED || bulletinStatus === STATUS.AUTH_EXPIRED)
      ? STATUS.AUTH_EXPIRED
      : taskStatus;
    const compatReason = compatStatus === STATUS.AUTH_EXPIRED
      ? (taskReason || bulletinReason)
      : taskReason;

    const courseRecord = {
      canvasCourseId: enrichedClass.canvasCourseId,
      aiCourseId: cls.classId,
      aiInstanceId: cls.instanceId,
      courseName: cls.name,
      className: cls.className,
      semester: cls.semester,
      status: compatStatus,
      totalTasks,
      reason: compatReason,
      coverageStatus,
      mappingStatus: mapped ? mapped.mappingStatus : (unmatchedEntry?.mappingStatus || AIHAOKE_STATUS.UNMATCHED),
      matchBasis: mapped ? mapped.matchBasis : "none",
      candidateCanvasCourseIds: unmatchedEntry ? unmatchedEntry.candidateCanvasCourseIds : [],
      taskStatus,
      taskReason,
      taskSummary,
      bulletinStatus,
      totalBulletins,
      bulletinReason,
      keepPreviousTasks,
      keepPreviousBulletins,
      task: {
        status: taskStatus,
        total: totalTasks,
        packKey: taskPackKey,
        summary: taskSummary,
        pagination: taskPagination,
        reason: taskReason,
        apiCode: taskApiCode
      },
      bulletin: {
        status: bulletinStatus,
        total: totalBulletins,
        packKey: bulletinPackKey,
        pagination: bulletinPagination,
        reason: bulletinReason,
        apiCode: bulletinApiCode
      }
    };
    courses.push(courseRecord);
    courseResultByClassId.set(cls.classId, courseRecord);
  }

  // Merge per-class task & bulletin outcomes back into the per-Canvas-course coverage view
  const coverage = matching.canvasCoverage.map(row => {
    const clsRecord = row.aiClassId ? (courseResultByClassId.get(row.aiClassId) || null) : null;
    if (clsRecord) {
      return {
        ...row,
        aiInstanceId: clsRecord.aiInstanceId,
        aiCourseName: clsRecord.courseName,
        aiClassName: clsRecord.className,
        aiSemester: clsRecord.semester,
        taskStatus: clsRecord.taskStatus,
        totalTasks: clsRecord.totalTasks,
        bulletinStatus: clsRecord.bulletinStatus,
        totalBulletins: clsRecord.totalBulletins,
        coverageStatus: clsRecord.coverageStatus,
        keepPreviousTasks: clsRecord.keepPreviousTasks,
        keepPreviousBulletins: clsRecord.keepPreviousBulletins,
        reason: row.reason || clsRecord.taskReason || clsRecord.bulletinReason || null
      };
    }
    const notApplicable = row.mappingStatus === AIHAOKE_STATUS.NOT_ENABLED;
    const preserve = !notApplicable;
    return {
      ...row,
      aiInstanceId: null,
      aiCourseName: null,
      aiClassName: null,
      aiSemester: null,
      taskStatus: notApplicable ? AIHAOKE_STATUS.NOT_ENABLED : row.mappingStatus,
      totalTasks: 0,
      bulletinStatus: notApplicable ? AIHAOKE_STATUS.NOT_ENABLED : row.mappingStatus,
      totalBulletins: 0,
      coverageStatus: notApplicable ? AIHAOKE_STATUS.NOT_ENABLED : row.mappingStatus,
      keepPreviousTasks: preserve,
      keepPreviousBulletins: preserve
    };
  });

  // Enrich unmatchedClasses with their collected task & bulletin outcomes
  const unmatchedClasses = matching.unmatchedClasses.map(u => {
    const clsRecord = courseResultByClassId.get(u.aiCourseId);
    return {
      ...u,
      taskStatus: clsRecord?.taskStatus || STATUS.ERROR,
      totalTasks: clsRecord?.totalTasks || 0,
      bulletinStatus: clsRecord?.bulletinStatus || AIHAOKE_STATUS.SKIPPED,
      totalBulletins: clsRecord?.totalBulletins || 0,
      taskPackKey: clsRecord?.task?.packKey || null,
      bulletinPackKey: clsRecord?.bulletin?.packKey || null,
      keepPreviousTasks: clsRecord?.keepPreviousTasks ?? true,
      keepPreviousBulletins: clsRecord?.keepPreviousBulletins ?? true
    };
  });

  const summary = {
    canvasCourseCount: coverage.length,
    discoveredEnabledCount: coverage.filter(c => c.discoveryStatus === "enabled").length,
    discoveredNotEnabledCount: coverage.filter(c => c.discoveryStatus === AIHAOKE_STATUS.NOT_ENABLED).length,
    discoveryFailedCount: coverage.filter(c => c.mappingStatus === "discovery_failed").length,
    discoveryPendingCount: coverage.filter(c => c.discoveryStatus === AIHAOKE_STATUS.DISCOVERY_NOT_RUN || c.discoveryStatus === AIHAOKE_STATUS.NO_SIS_ID).length,
    aiClassCount: classes.length,
    matchedClassCount: matching.classToCanvas.size,
    unmatchedClassCount: unmatchedClasses.length,
    ambiguousMappingCount: coverage.filter(c => c.mappingStatus === AIHAOKE_STATUS.AMBIGUOUS_MAPPING).length,
    needsVerificationCount: coverage.filter(c => c.mappingStatus === AIHAOKE_STATUS.NEEDS_VERIFICATION).length,
    taskOkCount: courses.filter(c => c.taskStatus === STATUS.OK).length,
    taskEmptyCount: courses.filter(c => c.taskStatus === AIHAOKE_STATUS.EMPTY).length,
    taskFailedCount: courses.filter(c => c.keepPreviousTasks).length,
    taskLicenseExpiredCount: courses.filter(c => c.taskStatus === AIHAOKE_STATUS.COURSE_LICENSE_EXPIRED).length,
    taskPermissionDeniedCount: courses.filter(c => c.taskStatus === AIHAOKE_STATUS.PERMISSION_DENIED).length,
    bulletinOkCount: courses.filter(c => c.bulletinStatus === STATUS.OK).length,
    bulletinEmptyCount: courses.filter(c => c.bulletinStatus === AIHAOKE_STATUS.EMPTY).length,
    bulletinFailedCount: courses.filter(c => c.keepPreviousBulletins).length,
    authExpiredCount: courses.filter(c => c.status === STATUS.AUTH_EXPIRED).length
  };

  return {
    renewed: session.renewed,
    hasTicket: !!session.ticket,
    discoveryMode: matching.discoveryMode,
    needsRediscovery: matching.needsRediscovery,
    packs,
    bulletinPacks,
    courses,
    classes,
    coverage,
    unmatchedClasses,
    mappingSnapshot: buildMappingSnapshot(discovered, classes, now),
    summary
  };
}

module.exports = {
  AIHAOKE_ORIGIN,
  LMS_ORIGIN,
  DEFAULT_AI_TOOL_ID,
  AIHAOKE_STATUS,
  isAllowedCampusHost,
  plainBulletinText,
  redactSecrets,
  normalizeBeijingTime,
  classifyAihaokeBusinessError,
  parseLtiForm,
  MemoryCookieJar,
  followLtiRedirects,
  discoverAihaokeViaCanvas,
  postAihaokeJson,
  verifyAihaokeToken,
  mintAihaokeTicket,
  loginAihaokeByTicket,
  ensureAihaokeSession,
  listMyAihaokeClasses,
  readAihaokeClassTasks,
  readAihaokeBulletins,
  matchCanvasCoursesToAihaokeClasses,
  buildMappingSnapshot,
  collectAllAihaokeHttp
};
