"use strict";
// Zero-browser, pure-HTTP sync orchestration for SJTU Canvas and AI 好课.
// Separates:
//   - checkAuth(options) : Pure-HTTP credential verification & AI 好课 rolling ticket renewal
//   - syncOnce(options)  : Pure-HTTP single-round background sync (no browser, no popup, atomic locking)
//   - openResult(options): Explicitly open generated local timeline HTML on user request
//   - getStatus(options) : Read sanitized sync/auth/lock state without network calls
//
// Designed for both CLI (collector/refresh.cjs), future scheduled daemons (SYNC-001-E),
// cloud deployments, and pluggable credential/multi-course modules (SYNC-001-A/B/D/E).

const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const defaultBuilder = require("./build.cjs");
const feeds = require("../app/feeds.js");
const {
  STATUS,
  EXIT_CODES,
  SyncError,
  defaultPaths,
  tokenDigest,
  resolveCredentials,
  saveRotatedAihaokeSession,
  loadSyncState,
  saveSyncState,
  writeJsonAtomic,
  recordAuthValid,
  recordAuthExpired,
  inspectSyncLock,
  acquireSyncLock,
  classifyError
} = require("./session.cjs");
const { CANVAS_ORIGIN, verifyCanvasToken, readCanvasHttp } = require("./canvas-http.cjs");
const {
  AIHAOKE_ORIGIN,
  AIHAOKE_STATUS,
  LMS_ORIGIN,
  discoverAihaokeViaCanvas,
  buildMappingSnapshot,
  ensureAihaokeSession,
  collectAllAihaokeHttp
} = require("./aihaoke-http.cjs");

const DEFAULT_RESULT_PATH = path.resolve(__dirname, "..", "private", "我的校园时间轴.html");

function shouldShortCircuitExpired(slot, currentDigest, { skipWhenAuthExpired, forceProbe }) {
  if (!skipWhenAuthExpired || forceProbe) return false;
  if (!slot || slot.status !== "expired") return false;
  // Automatically lift short-circuit if the user updated the token/ticket since expiry!
  if (currentDigest && slot.lastFailedDigest && slot.lastFailedDigest !== currentDigest) return false;
  return true;
}

async function checkAuth(options = {}) {
  const startedAt = Date.now();
  const paths = defaultPaths(options);
  const state = loadSyncState(paths.statePath);
  const creds = resolveCredentials(options);
  const dryRun = !!options.dryRun;

  const canvasCheck = { configured: !!creds.canvasToken, status: STATUS.CONFIG_MISSING, reason: null };
  const aihaokeCheck = {
    configured: !!(creds.aihaokeToken || creds.aihaokeTicket),
    status: STATUS.CONFIG_MISSING,
    renewed: false,
    hasRollingTicket: !!creds.aihaokeTicket,
    reason: null
  };

  if (creds.canvasToken) {
    try {
      await verifyCanvasToken({ ...options, token: creds.canvasToken });
      canvasCheck.status = STATUS.OK;
      recordAuthValid(state, "canvas", Date.now());
      state.auth.canvas.lastFailedDigest = null;
    } catch (err) {
      const classified = publicError(err, STATUS.ERROR);
      canvasCheck.status = classified.code;
      canvasCheck.reason = classified.reason;
      if (classified.code === STATUS.AUTH_EXPIRED) {
        recordAuthExpired(state, "canvas", Date.now(), classified.reason);
        state.auth.canvas.lastFailedDigest = tokenDigest(creds.canvasToken);
      }
    }
  } else {
    canvasCheck.reason = "尚未配置 SJTU_CANVAS_TOKEN（可在交大 Canvas 账户设置中生成个人访问令牌）。";
  }

  if (creds.aihaokeToken || creds.aihaokeTicket) {
    try {
      const rotated = await ensureAihaokeSession({
        ...options,
        token: creds.aihaokeToken,
        ticket: creds.aihaokeTicket || creds.rotatedAihaokeTicket,
        onCredentialsRotated: async next => {
          if (!dryRun && options.useRotatedStore !== false) {
            saveRotatedAihaokeSession(paths.rotatedAuthPath, { ...next, sourceDigest: creds.baseAihaokeDigest });
          }
          if (typeof options.onCredentialsRotated === "function") {
            await options.onCredentialsRotated(next);
          }
        }
      });
      aihaokeCheck.status = STATUS.OK;
      aihaokeCheck.renewed = !!rotated.renewed;
      aihaokeCheck.hasRollingTicket = !!rotated.ticket;
      recordAuthValid(state, "aihaoke", Date.now(), { renewed: rotated.renewed });
      state.auth.aihaoke.lastFailedDigest = null;
    } catch (err) {
      const classified = publicError(err, STATUS.ERROR);
      aihaokeCheck.status = classified.code;
      aihaokeCheck.reason = classified.reason;
      if (classified.code === STATUS.AUTH_EXPIRED) {
        recordAuthExpired(state, "aihaoke", Date.now(), classified.reason);
        state.auth.aihaoke.lastFailedDigest = tokenDigest(creds.aihaokeToken + "|" + creds.aihaokeTicket);
      }
    }
  } else {
    aihaokeCheck.reason = "尚未配置 SJTU_AIHAOKE_TOKEN / SJTU_AIHAOKE_TICKET（未配置时仅同步 Canvas）。";
  }

  const now = Date.now();
  let overallStatus = STATUS.OK;
  let overallReason = "凭证校验通过。";
  if (canvasCheck.status !== STATUS.OK) {
    overallStatus = canvasCheck.status;
    overallReason = canvasCheck.reason || "Canvas 凭证校验未通过。";
  } else if (aihaokeCheck.configured && aihaokeCheck.status !== STATUS.OK) {
    overallStatus = STATUS.PARTIAL;
    overallReason = "Canvas 凭证有效；AI 好课凭证异常：" + (aihaokeCheck.reason || aihaokeCheck.status);
  } else if (!aihaokeCheck.configured) {
    overallReason = "Canvas 凭证有效；AI 好课尚未配置凭证。";
  }

  state.lastRun = {
    time: now,
    mode: "check",
    transport: "http",
    status: overallStatus,
    reason: overallReason,
    durationMs: now - startedAt
  };
  saveSyncState(paths.statePath, state);

  return {
    ok: overallStatus === STATUS.OK,
    mode: "check",
    transport: "http",
    status: overallStatus,
    reason: overallReason,
    time: now,
    durationMs: now - startedAt,
    credentialSources: creds.sources,
    canvas: canvasCheck,
    aihaoke: aihaokeCheck,
    state
  };
}


// Only allow fixed status codes and safe, local explanations in public summaries.
const statuses = new Set([...Object.values(STATUS), ...Object.values(AIHAOKE_STATUS),
  "not_returned","discovery_failed","enabled","matched","complete","failed"]);
const safeStatus = code => statuses.has(code) ? code : STATUS.ERROR;
const reasonFor = code => code === "course_license_expired" ? "本课程已超出授权运行时长，保留旧清单。" :
  feeds.describe(code)+"，请核对来源。";
function publicError(error, fallback) {
  const code = safeStatus(classifyError(error, fallback).code);
  return {code,reason:reasonFor(code)};
}
function prepareCanvas(raw, previous, summary) {
  if (!raw || raw.provider !== "canvas") throw new SyncError(STATUS.LAYOUT_CHANGED,"Canvas 格式异常");
  delete raw.sync;
  const cov = raw.coverage;
  const gaps = cov?.gaps || [];
  if (raw.errors?.length || cov?.status === "failed" || gaps.some(g => g.required)) {
    throw new SyncError(STATUS.NETWORK_ERROR,"Canvas 必需来源未返回");
  }
  if (cov) {
    for (const gap of gaps) {
      gap.status=safeStatus(gap.status);
      gap.reason=reasonFor(gap.status);
    }
    cov.retained = {};
    const warnings = cov.warnings || [];
    const invalid = warnings.filter(w => ["planner-item-invalid","todo-item-invalid","missing-submission-invalid",
      "old-announcement-detail-unusable"].includes(w.code));
    for (const [key,field] of [["todo","todo"],["missing_submissions","missingSubmissions"]]) {
      const failed = gaps.some(g => g.id === key);
      const malformed = invalid.some(w => w.source === "users/self/"+key);
      const old = previous?.[field];
      if ((failed || malformed) && old) {
        const at = previous.coverage?.retained?.[key] || previous.time;
        if (failed) {
          cov.retained[key] = at;
          raw[field] = old;
        } else {
          // A malformed row does not make every successful row stale.
          const id = x => JSON.stringify([x.course,x.groupId,x.type,x.todoType,x.id ?? x.htmlUrl]);
          const fresh = new Set(raw[field].map(id));
          for (const x of old) {
            if ((x.id != null || x.htmlUrl) && !fresh.has(id(x))) {
              raw[field].push({...x,retainedAt:x.retainedAt || at});
            }
          }
        }
      }
    }
    if (gaps.some(g => g.id === "announcement_details") || invalid.some(w => w.source === "announcement_details")) {
      const old = new Map((previous?.notices || []).map(n => [n.course+":"+n.id,n]));
      for (const n of raw.notices) {
        const prior = old.get(n.course+":"+n.id);
        if (n.text || !prior?.text || n.sources?.includes("announcements")) continue;
        n.text = prior.text;
        n.images = prior.images;
        n.attachments = prior.attachments;
        n.retainedAt = prior.retainedAt || previous.time;
      }
    }
    for (const src of cov.sources || []) {
      const prev = previous?.coverage?.sources?.find(x => x.id === src.id);
      const incomplete = invalid.some(w => w.source === src.id || w.source === "users/self/"+src.id);
      if (incomplete) src.status = "partial";
      src.lastSuccessAt = src.status === "ok" ? raw.time : (prev?.lastSuccessAt || cov.retained[src.id] || null);
    }
    cov.unparsedCount = invalid.length;
    if (invalid.length || gaps.length || raw.plannedUnmapped?.length || raw.planned?.some(p=>p.identityUncertain) ||
        cov.complete === false || cov.status === "partial") {
      cov.status = "partial";
      cov.complete = false;
    }
  }
  const parsed = feeds.parse(raw);
  if (cov) cov.feedsCoverage = {complete:cov.unparsedCount===0,rowCount:parsed.rows.length,unparsedCount:cov.unparsedCount};
  const partial = cov?.status === "partial" || !!raw.plannedUnmapped?.length;
  Object.assign(summary,{
    status:partial ? STATUS.PARTIAL : STATUS.OK,
    courseCount:raw.courses.length, assignmentCount:raw.assignments.length, noticeCount:raw.notices.length,
    eventCount:raw.events.length, plannedCount:raw.planned.length, todoCount:raw.todo?.length || 0,
    missingCount:raw.missingSubmissions?.length || 0, errorCount:0,
    coverage:{status:partial?"partial":cov?"complete":"unknown",gapCount:gaps.length,
      unmappedCount:raw.plannedUnmapped?.length || 0, unparsedCount:cov?.unparsedCount || 0, rowCount:parsed.rows.length,
      gaps:gaps.map(g => ({id:["todo","missing_submissions","announcement_details"].includes(g.id)?g.id:"other",
        status:safeStatus(g.status)}))},
    reason:partial?"Canvas 有补充来源失败或待核实项目。":null
  });
}

const healthy = status => status === STATUS.OK || status === "empty";
const channelSpecs = [
  {provider:"learning",field:"tasks",list:"packs",status:"taskStatus",keep:"keepPreviousTasks",total:"totalTasks"},
  {provider:"learning-bulletin",field:"bulletins",list:"bulletinPacks",status:"bulletinStatus",keep:"keepPreviousBulletins",total:"totalBulletins"}
];
function readChannels(result, time, previous, summary) {
  if (!Array.isArray(result?.courses)) throw new SyncError(STATUS.LAYOUT_CHANGED,"班级列表格式异常");
  const updates = [], failures = [], channels = [];
  const classes = new Map();
  const idOf = id => {
    if (!Number.isSafeInteger(id) || id <= 0) throw new SyncError(STATUS.LAYOUT_CHANGED,"班级编号无效");
    return id;
  };
  for (const c of result.courses) {
    const id = idOf(c.aiCourseId);
    if (classes.has(id)) throw new SyncError(STATUS.LAYOUT_CHANGED,"重复班级");
    classes.set(id,c);
  }
  const items = new Map();
  for (const spec of channelSpecs) {
    for (const item of result[spec.list] || []) {
      const id = idOf(item.aiCourseId ?? item.pack?.course);
      const key = spec.provider+"-"+id;
      if (!classes.has(id)) classes.set(id,{aiCourseId:id});
      items.set(key, items.has(key) ? null : item);
    }
  }
  const courses = [];
  for (const [id,c] of classes) {
    const canvasCourseId = c.canvasCourseId == null ? null : idOf(c.canvasCourseId);
    const row = {aiCourseId:id,canvasCourseId,mappingStatus:safeStatus(c.mappingStatus || "discovery_not_run")};
    for (const spec of channelSpecs) {
      const key = spec.provider+"-"+id, item = items.get(key);
      const compat = spec.field==="tasks" ? c.status : null;
      let status = safeStatus(c[spec.status] || compat || (item ? "ok" : "not_returned"));
      if (c[spec.keep] && healthy(status)) status = "partial";
      if (healthy(status)) {
        try {
          let pack;
          if (status === "empty") {
            if (items.has(key) || (c[spec.total] ?? 0) !== 0) throw Error("空清单与返回记录冲突");
            pack = {provider:spec.provider,course:id,canvasCourseId,name:c.courseName || previous.get(key)?.name,
              className:c.className,semester:c.semester,instanceId:c.aiInstanceId,time,
              total:0,confirmedEmpty:true,[spec.field]:[]};
          } else {
            pack = item?.pack;
            if (!pack || !pack.total || pack.provider!==spec.provider || pack.course!==id ||
                (item.key && item.key!==key && !(spec.field==="tasks" && item.key==="learning")) ||
                (c[spec.total]!=null && c[spec.total]!==pack.total) ||
                (pack.canvasCourseId!=null && pack.canvasCourseId!==canvasCourseId)) throw Error("班级或总数不一致");
            pack = {...pack,canvasCourseId};
          }
          if (feeds.parse(pack).key!==key || pack.time<previous.get(key)?.time) throw Error("无效清单");
          updates.push({key,pack});
          row[spec.total] = pack.total;
        } catch {
          status = STATUS.LAYOUT_CHANGED;
        }
      }
      if (!healthy(status) && status!=="skipped") failures.push(status);
      row[spec.status] = status;
      row[spec.keep] = !healthy(status);
      row[spec.total] ??= 0;
      channels.push({key,canvasCourseId,status,mappingStatus:row.mappingStatus});
    }
    row.coverageStatus = safeStatus(c.coverageStatus || "ok");
    if (!healthy(row.coverageStatus)) failures.push(row.coverageStatus);
    else if (row.keepPreviousTasks || (row.keepPreviousBulletins && row.bulletinStatus!=="skipped")) row.coverageStatus="partial";
    row.status = row.taskStatus;
    row.saved = false;
    courses.push(row);
  }
  const seen = new Set(channels.map(c=>c.key));
  for (const key of previous.keys()) {
    if (key!=="canvas" && !seen.has(key)) {
      channels.push({key,status:"not_returned"});
      failures.push("not_returned");
    }
  }
  const coverage = (result.coverage || []).map(c=>({
    canvasCourseId:idOf(c.canvasCourseId),mappingStatus:safeStatus(c.mappingStatus),
    aiClassId:c.aiClassId==null?null:idOf(c.aiClassId),discoveryStatus:safeStatus(c.discoveryStatus)
  }));
  if (coverage.some(c=>c.mappingStatus==="discovery_failed")) failures.push("discovery_failed");
  const status = failures.includes(STATUS.AUTH_EXPIRED) ? STATUS.AUTH_EXPIRED : failures[0] || (courses.length ? STATUS.OK : "empty");
  Object.assign(summary,{courses,status,reason:failures.length?reasonFor(status):null,
    renewed:!!result.renewed,hasRollingTicket:!!result.hasTicket,
    discoveryMode:["none","full","cached","summary_only"].includes(result.discoveryMode)?result.discoveryMode:"none",
    needsRediscovery:!!result.needsRediscovery,unmatchedCount:result.unmatchedClasses?.length || 0,
    taskEmptyCount:courses.filter(c=>c.taskStatus==="empty").length,
    bulletinEmptyCount:courses.filter(c=>c.bulletinStatus==="empty").length,
    failureCount:channels.filter(c=>!healthy(c.status)&&c.status!=="skipped").length});
  return {updates,channels,coverage};
}

async function syncOnce(options = {}) {
  const startedAt = Date.now();
  const paths = defaultPaths(options);
  const state = loadSyncState(paths.statePath);
  const creds = resolveCredentials(options);
  const dryRun = !!options.dryRun || options.save === false;
  const forceProbe = !!options.forceProbe;
  const skipWhenAuthExpired = options.skipWhenAuthExpired !== false;
  const canvasReaderFn = options.canvasReader || readCanvasHttp;
  const learningCollectorFn = options.learningCollector || collectAllAihaokeHttp;
  const log = typeof options.log === "function" ? options.log : () => {};

  // Check missing Canvas token up-front before acquiring lock / hitting network.
  if (!creds.canvasToken && !options.canvasReader) {
    const now = Date.now();
    const reason = "尚未配置 Canvas 个人访问令牌（SJTU_CANVAS_TOKEN）。";
    state.lastRun = {
      time: now,
      mode: "sync",
      transport: "http",
      status: STATUS.CONFIG_MISSING,
      reason,
      durationMs: now - startedAt,
      skippedNetwork: true
    };
    saveSyncState(paths.statePath, state);
    return {
      ok: false,
      partial: false,
      mode: "sync",
      transport: "http",
      status: STATUS.CONFIG_MISSING,
      reason,
      time: now,
      durationMs: now - startedAt,
      dryRun,
      skippedNetwork: true,
      needsReauth: false,
      shouldNotifyReauth: false,
      canvas: { status: STATUS.CONFIG_MISSING, saved: false, reason },
      learning: { status: "skipped", savedCount: 0, courses: [], reason: "Canvas 未配置" },
      built: false,
      output: null,
      state
    };
  }

  // Short-circuit repeated background polls when Canvas token is already known expired and unchanged.
  const canvasDigest = tokenDigest(creds.canvasToken);
  if (shouldShortCircuitExpired(state.auth.canvas, canvasDigest, { skipWhenAuthExpired, forceProbe })) {
    const now = Date.now();
    const reason = "Canvas 访问令牌已过期，等待更新授权（已跳过重复后台请求）。";
    state.lastRun = {
      time: now,
      mode: "sync",
      transport: "http",
      status: STATUS.AUTH_EXPIRED,
      reason,
      durationMs: now - startedAt,
      skippedNetwork: true
    };
    saveSyncState(paths.statePath, state);
    return {
      ok: false,
      partial: false,
      mode: "sync",
      transport: "http",
      status: STATUS.AUTH_EXPIRED,
      reason,
      time: now,
      durationMs: now - startedAt,
      dryRun,
      skippedNetwork: true,
      needsReauth: true,
      shouldNotifyReauth: false,
      canvas: { status: STATUS.AUTH_EXPIRED, saved: false, reason },
      learning: { status: "skipped", savedCount: 0, courses: [], reason: "等待更新 Canvas 授权" },
      built: false,
      output: null,
      state
    };
  }

  let lock;
  try {
    lock = await acquireSyncLock(paths.lockPath, {
      mode: "sync",
      waitMs: options.lockWaitMs || 0,
      staleMs: options.lockStaleMs
    });
  } catch (err) {
    const classified = classifyError(err, STATUS.LOCKED);
    const now = Date.now();
    return {
      ok: false,
      partial: false,
      mode: "sync",
      transport: "http",
      status: classified.code,
      reason: classified.reason,
      detail: classified.detail,
      time: now,
      durationMs: now - startedAt,
      dryRun,
      skippedNetwork: true,
      needsReauth: false,
      shouldNotifyReauth: false,
      canvas: { status: classified.code, saved: false, reason: classified.reason },
      learning: { status: "skipped", savedCount: 0, courses: [], reason: classified.reason },
      built: false,
      output: null,
      state
    };
  }


  const canvasSummary = {status:STATUS.ERROR,saved:false,courseCount:0,errorCount:0,reason:null};
  const learningSummary = {status:"skipped",savedCount:0,bulletinSavedCount:0,renewed:false,
    hasRollingTicket:!!creds.aihaokeTicket,courses:[],discoveredEnabledCount:null,reason:null};
  let overallStatus=STATUS.OK, overallReason="纯 HTTP 单轮同步完成。";
  let needsReauth=false, shouldNotifyReauth=false, output=null, built=false;
  let discoverySummary=null;

  try {
    let previous=new Map(), canvasResult;
    const customStorage=!!options.savePack;
    try {
      canvasResult=await canvasReaderFn({...options,token:creds.canvasToken});
      if (options.loadPacks) previous=await options.loadPacks();
      else if (options.outputDir || (!customStorage && !dryRun)) {
        previous=defaultBuilder.readPacks({outputDir:options.outputDir,dryRun});
      }
      canvasResult=structuredClone(canvasResult);
      prepareCanvas(canvasResult,previous.get("canvas"),canvasSummary);
      if (canvasResult.time<previous.get("canvas")?.time) throw new SyncError(STATUS.LAYOUT_CHANGED,"旧快照");
      recordAuthValid(state,"canvas",Date.now());
      state.auth.canvas.lastFailedDigest=null;
      log("Canvas 已读取 "+canvasSummary.courseCount+" 门课。");
    } catch (err) {
      const failure=publicError(err,STATUS.LAYOUT_CHANGED);
      overallStatus=canvasSummary.status=failure.code;
      overallReason=canvasSummary.reason="Canvas "+failure.reason;
      canvasSummary.errorCount=canvasResult?.errors?.length||0;
      if (failure.code===STATUS.AUTH_EXPIRED) {
        needsReauth=true;
        ({shouldNotifyReauth}=recordAuthExpired(state,"canvas",Date.now(),overallReason));
        state.auth.canvas.lastFailedDigest=canvasDigest;
      }
      learningSummary.reason="Canvas 未完成，已跳过 AI 好课读取并保留旧数据。";
    }

    // Keep the hard-failure gate separate from supplemental gaps. Aggregate partial
    // results only after both readers have had their turn.
    if (overallStatus===STATUS.OK) {
      const time=canvasResult.time;
      const aiToken=creds.aihaokeToken||creds.rotatedAihaokeToken;
      const aiTicket=creds.aihaokeTicket||creds.rotatedAihaokeTicket;
      const aiDigest=tokenDigest(aiToken+"|"+aiTicket);
      let learning=null, discoveryFailed=false;
      let discovered=options.discovered, cache=null, nextCache=null, snapshot=null;
      const cachePath=path.join(paths.stateDir,"aihaoke-mapping.json");
      const roster=canvasResult.courses.map(c=>[c.id,c.semester||"",c.courseCode||""]).sort((a,b)=>a[0]-b[0]);
      if (options.skipLearning!==true) {
        // Discovery is opt-in. Reuse this user's evidence until an explicit scan,
        // a roster change or a rediscovery request from the previous round.
        if (fs.existsSync(cachePath)) {
          try {
            const stored=JSON.parse(fs.readFileSync(cachePath,"utf8"));
            if (stored.version===1 && stored.owner===canvasDigest && Array.isArray(stored.discovered)) cache=stored;
          } catch { discoveryFailed=true; }
        }
        const refresh=cache && (cache.needsRediscovery || JSON.stringify(cache.roster)!==JSON.stringify(roster));
        if (!discovered && (options.discoverAihaoke || options.autoDiscover || refresh) && creds.canvasToken) {
          try {
            discovered=await (options.discoverer||discoverAihaokeViaCanvas)({
              ...options,canvasToken:creds.canvasToken,courses:canvasResult.courses
            });
            if (!Array.isArray(discovered) || !discovered.length) throw Error("缺少发现结果");
            discoveryFailed=false;
          } catch {
            discoveryFailed=true;
            discovered=null;
          }
          cache=null;
        }
        const records=discovered || cache?.discovered;
        if (records) {
          discoverySummary=records.map(d=>({canvasCourseId:Number(d.canvasCourseId),hasAihaoke:!!d.hasAihaoke,status:safeStatus(d.status)}));
          learningSummary.discoveredEnabledCount=discoverySummary.filter(d=>d.hasAihaoke).length;
        }
        if (!aiToken && !aiTicket && !options.learningCollector) {
          learningSummary.status=STATUS.CONFIG_MISSING;
          learningSummary.reason="AI 好课未接入，本次仅同步 Canvas。";
        } else if (shouldShortCircuitExpired(state.auth.aihaoke,aiDigest,{skipWhenAuthExpired,forceProbe})) {
          needsReauth=true;
          learningSummary.status=STATUS.AUTH_EXPIRED;
          learningSummary.reason="AI 好课授权已过期，已跳过重复请求。";
        } else {
          try {
            const result=await learningCollectorFn({
              ...options,canvasResult,discovered,mappingCache:cache||options.mappingCache,autoDiscover:false,
              token:aiToken,ticket:aiTicket,STATUS,SyncError,
              onCredentialsRotated:async next=>{
                if (!dryRun && options.useRotatedStore!==false) {
                  saveRotatedAihaokeSession(paths.rotatedAuthPath,{...next,sourceDigest:creds.baseAihaokeDigest});
                }
                if (typeof options.onCredentialsRotated==="function") await options.onCredentialsRotated(next);
              }
            });
            learning=readChannels(result,time,previous,learningSummary);
            if (learningSummary.status!==STATUS.AUTH_EXPIRED) {
              recordAuthValid(state,"aihaoke",Date.now(),{renewed:learningSummary.renewed});
              state.auth.aihaoke.lastFailedDigest=null;
            }
            snapshot=result.mappingSnapshot || cache;
          } catch(err) {
            const failure=publicError(err,STATUS.ERROR);
            learningSummary.status=failure.code;
            learningSummary.reason=failure.reason;
          }
          if (learningSummary.status===STATUS.AUTH_EXPIRED) {
            needsReauth=true;
            ({shouldNotifyReauth}=recordAuthExpired(state,"aihaoke",Date.now(),learningSummary.reason));
            state.auth.aihaoke.lastFailedDigest=aiDigest;
          }
        }
      }
      // A successful discovery remains useful even when the independent class
      // request failed. The next round must still verify the class list.
      if (!snapshot && !options.skipLearning && discovered && !discoveryFailed) {
        snapshot=buildMappingSnapshot(discovered,[],time);
      }
      if (snapshot) {
        const trusted=snapshot.discovered.filter(d=>d.status==="not_enabled"||
          (d.status==="enabled" && d.entries?.length));
        nextCache={...snapshot,owner:canvasDigest,roster,
          discovered:trusted.map(({reason,...record})=>record),
          needsRediscovery:!!learningSummary.needsRediscovery || trusted.length!==roster.length};
        learningSummary.needsRediscovery=nextCache.needsRediscovery;
      }
      if (discoveryFailed && !nextCache) {
        nextCache={version:1,owner:canvasDigest,roster,discovered:[],needsRediscovery:true};
        learningSummary.needsRediscovery=true;
      }
      if (discoveryFailed && healthy(learningSummary.status)) {
        learningSummary.status=STATUS.PARTIAL;
        learningSummary.reason="课程对应关系读取失败，待重新核实。";
      }
      const aiFailure=![STATUS.OK,"empty",STATUS.CONFIG_MISSING,"skipped"].includes(learningSummary.status);
      if (aiFailure || canvasSummary.status===STATUS.PARTIAL || discoveryFailed) {
        overallStatus=STATUS.PARTIAL;
        overallReason="部分成功，未更新的来源请核实最近一次成功时间。";
      }
      const channels=learning?.channels || [...previous.keys()].filter(k=>k!=="canvas")
        .map(key=>({key,status:learningSummary.status}));
      const mapped=new Map(learning?.coverage.map(c=>[c.canvasCourseId,c]));
      const coverage=canvasResult.courses.map(c=>{
        if (!discoveryFailed && mapped.has(c.id)) return mapped.get(c.id);
        const record=discoverySummary?.find(d=>d.canvasCourseId===c.id);
        const mappingStatus=discoveryFailed?"discovery_failed":!record?"discovery_not_run":
          record.status==="not_enabled"?"not_enabled":
          record.hasAihaoke || record.status==="no_sis_id"?"needs_verification":"discovery_failed";
        return {canvasCourseId:c.id,mappingStatus};
      });
      // Reader timestamps can differ by seconds or minutes in a real HTTP run.
      // Keep them intact and publish one attempt timestamp for the whole batch.
      const at=Math.max(time,...(learning?.updates||[]).map(item=>item.pack.time));
      canvasResult.sync={at,status:overallStatus,learningStatus:learningSummary.status,channels,coverage};
      const savedPacks=[{key:"canvas",pack:canvasResult},...(learning?.updates || [])];
      try {
        const effective=defaultBuilder.compose(previous,savedPacks);
        if (!dryRun) {
          const args={savedPacks,previous,outputDir:options.outputDir,canvasSummary,learningSummary,skipBuild:options.skipBuild};
          if (customStorage) {
            for (const item of savedPacks) await options.savePack(item.key,item.pack);
            if (!options.skipBuild && options.build) output=await options.build(args);
          } else {
            output=await (options.build||defaultBuilder.build)(args);
          }
          built=!!output;
          canvasSummary.saved=true;
          for (const c of learningSummary.courses) {
            c.saved=healthy(c.taskStatus);
            c.bulletinSaved=healthy(c.bulletinStatus);
            if (c.taskStatus==="ok") learningSummary.savedCount++;
            if (c.bulletinStatus==="ok") learningSummary.bulletinSavedCount++;
          }
          if (nextCache) writeJsonAtomic(cachePath,nextCache);
          if (typeof options.onPacks==="function") {
            await options.onPacks(effective,{status:overallStatus,canvas:canvasSummary,learning:learningSummary,built,output});
          }
        }
      } catch {
        overallStatus=STATUS.ERROR;
        overallReason=canvasSummary.saved?"快照已保存，映射缓存或本机回调失败。":"快照生成失败，未发布本轮结果。";
        if (!canvasSummary.saved) {
          canvasSummary.status=STATUS.ERROR;
          canvasSummary.reason=overallReason;
          if (learning) {
            learningSummary.status=STATUS.ERROR;
            learningSummary.reason=overallReason;
          }
        }
      }
    }
    const now=Date.now(), durationMs=now-startedAt;
    for (const [key,summary] of [["canvas",canvasSummary],["learning",learningSummary]]) {
      const source=state.sources[key];
      if (canvasSummary.saved && healthy(summary.status)) source.lastSuccessAt=now;
      source.lastStatus=summary.status;
      source.lastError=summary.reason;
    }
    state.lastRun={
      time:now,mode:"sync",transport:"http",status:overallStatus,reason:overallReason,durationMs,dryRun,
      skippedNetwork:false,
      canvas:{status:canvasSummary.status,courseCount:canvasSummary.courseCount,errorCount:canvasSummary.errorCount,
        coverage:canvasSummary.coverage},
      learning:{status:learningSummary.status,savedCount:learningSummary.savedCount,
        bulletinSavedCount:learningSummary.bulletinSavedCount,renewed:learningSummary.renewed,total:learningSummary.courses.length,
        taskEmptyCount:learningSummary.taskEmptyCount,bulletinEmptyCount:learningSummary.bulletinEmptyCount,
        failureCount:learningSummary.failureCount,discoveryMode:learningSummary.discoveryMode,
        needsRediscovery:learningSummary.needsRediscovery}
    };
    saveSyncState(paths.statePath,state);
    return {
      ok:overallStatus===STATUS.OK,partial:overallStatus===STATUS.PARTIAL,mode:"sync",transport:"http",
      status:overallStatus,reason:overallReason,time:now,durationMs,dryRun,skippedNetwork:false,
      needsReauth,shouldNotifyReauth,canvas:canvasSummary,learning:learningSummary,
      discovery:discoverySummary,built,output,state
    };
  } finally {
    lock.release();
  }
}

function openResult(options = {}) {
  const target = path.resolve(options.outputPath || (options.outputDir && path.join(options.outputDir,"我的校园时间轴.html")) || DEFAULT_RESULT_PATH);
  if (!fs.existsSync(target)) {
    return { ok: false, opened: false, path: target, reason: "尚未生成本地快照文件，请先完成同步。" };
  }
  if (process.platform === "win32") {
    execFile("explorer.exe", [target]);
    return { ok: true, opened: true, path: target };
  }
  return { ok: true, opened: false, path: target, reason: "当前系统请手动打开该文件。" };
}

function getStatus(options = {}) {
  const paths = defaultPaths(options);
  const state = loadSyncState(paths.statePath);
  const creds = resolveCredentials(options);
  const lock = inspectSyncLock(paths.lockPath);
  const resultPath = path.resolve(options.outputPath || (options.outputDir && path.join(options.outputDir,"我的校园时间轴.html")) || DEFAULT_RESULT_PATH);
  return {
    transport: "http",
    statePath: paths.statePath,
    credentials: {
      canvasConfigured: !!creds.canvasToken,
      canvasSource: creds.sources.canvas,
      aihaokeConfigured: !!(creds.aihaokeToken || creds.aihaokeTicket || creds.rotatedAihaokeToken || creds.rotatedAihaokeTicket),
      aihaokeTokenSource: creds.sources.aihaokeToken,
      aihaokeTicketSource: creds.sources.aihaokeTicket
    },
    lock: {
      locked: lock.locked,
      stale: lock.stale,
      holderPid: lock.info?.pid ?? null,
      holderMode: lock.info?.mode ?? null
    },
    resultExists: fs.existsSync(resultPath),
    auth: state.auth,
    sources: state.sources,
    lastRun: state.lastRun
  };
}

module.exports = {
  CANVAS_ORIGIN,
  AIHAOKE_ORIGIN,
  LMS_ORIGIN,
  STATUS,
  EXIT_CODES,
  SyncError,
  checkAuth,
  syncOnce,
  openResult,
  getStatus
};
