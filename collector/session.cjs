"use strict";
// Zero-browser, pure-HTTP session, credential loading, cross-process locking,
// sanitized sync state, and error classification.
// Zero external dependencies (Node.js 24 built-ins only).
// Designed to accept credentials from a future unified Settings / API-Key manager,
// environment variables, or local git-ignored .env file.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const STATUS = Object.freeze({
  OK: "ok",
  PARTIAL: "partial",
  AUTH_EXPIRED: "auth_expired",
  CONFIG_MISSING: "config_missing",
  NETWORK_ERROR: "network_error",
  LAYOUT_CHANGED: "layout_changed",
  LOCKED: "profile_locked", // kept string value for backwards compatibility with callers
  ERROR: "error"
});

const EXIT_CODES = Object.freeze({
  [STATUS.OK]: 0,
  [STATUS.PARTIAL]: 2,
  [STATUS.AUTH_EXPIRED]: 3,
  [STATUS.LOCKED]: 4,
  [STATUS.NETWORK_ERROR]: 5,
  [STATUS.LAYOUT_CHANGED]: 6,
  [STATUS.CONFIG_MISSING]: 7,
  [STATUS.ERROR]: 1
});

class SyncError extends Error {
  constructor(code, message, detail = null, cause = undefined) {
    super(message);
    this.name = "SyncError";
    this.code = code || STATUS.ERROR;
    this.detail = detail;
    if (cause !== undefined) this.cause = cause;
  }
}

function defaultPaths(options = {}) {
  const baseDir = path.resolve(
    options.stateDir || process.env.CAMPUS_STATE_DIR ||
    path.join(process.env.LOCALAPPDATA || os.homedir(), "CampusTimeline")
  );
  const statePath = path.resolve(options.statePath || path.join(baseDir, "sync-state.json"));
  const lockPath = path.resolve(options.lockPath || path.join(baseDir, "sync.lock.json"));
  const rotatedAuthPath = path.resolve(
    options.rotatedAuthPath || path.join(baseDir, "aihaoke-session.json")
  );
  const envFile = options.envFile !== undefined
    ? (options.envFile ? path.resolve(options.envFile) : null)
    : path.resolve(__dirname, "..", ".env");
  return { stateDir: baseDir, statePath, lockPath, rotatedAuthPath, envFile };
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

function parseDotEnvFile(envFile) {
  const result = {};
  if (!envFile || !fs.existsSync(envFile)) return result;
  try {
    const raw = fs.readFileSync(envFile, "utf8").replace(/^\uFEFF/, "");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const idx = trimmed.indexOf("=");
      if (idx <= 0) continue;
      const key = trimmed.slice(0, idx).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      let val = trimmed.slice(idx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      result[key] = val.trim();
    }
  } catch {}
  return result;
}

function loadRotatedAihaokeSession(rotatedAuthPath) {
  if (!rotatedAuthPath || !fs.existsSync(rotatedAuthPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(rotatedAuthPath, "utf8"));
    if (!raw || raw.version !== 1) return null;
    return {
      token: typeof raw.token === "string" ? raw.token.trim() : "",
      ticket: typeof raw.ticket === "string" ? raw.ticket.trim() : "",
      sourceDigest: typeof raw.sourceDigest === "string" ? raw.sourceDigest : "",
      updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : null
    };
  } catch {
    return null;
  }
}

function saveRotatedAihaokeSession(rotatedAuthPath, session) {
  if (!rotatedAuthPath) return;
  writeJsonAtomic(rotatedAuthPath, {
    version: 1,
    token: String(session.token || "").trim(),
    ticket: String(session.ticket || "").trim(),
    sourceDigest: String(session.sourceDigest || ""),
    updatedAt: Number.isFinite(session.updatedAt) ? session.updatedAt : Date.now()
  });
}

function tokenDigest(value) {
  const s = String(value || "").trim();
  if (!s) return "";
  return crypto.createHash("sha256").update("campus-timeline:v2:" + s).digest("hex").slice(0, 16);
}

// Pluggable credential resolver:
// Priority: explicit options.credentials > process.env > local .env > rotated session file (for AI好课 rolling renewal).
function resolveCredentials(options = {}) {
  const paths = defaultPaths(options);
  const envVars = options.env !== undefined ? (options.env || {}) : process.env;
  const dotEnv = options.loadDotEnv === false ? {} : parseDotEnvFile(paths.envFile);
  const explicit = options.credentials || {};
  const rotated = options.useRotatedStore === false ? null : loadRotatedAihaokeSession(paths.rotatedAuthPath);

  const pick = (explicitVal, envKey) => {
    if (typeof explicitVal === "string" && explicitVal.trim()) return { value: explicitVal.trim(), source: "options" };
    if (typeof envVars[envKey] === "string" && envVars[envKey].trim()) return { value: envVars[envKey].trim(), source: "env" };
    if (typeof dotEnv[envKey] === "string" && dotEnv[envKey].trim()) return { value: dotEnv[envKey].trim(), source: "dotenv" };
    return { value: "", source: "none" };
  };

  const canvas = pick(explicit.canvasToken, "SJTU_CANVAS_TOKEN");
  let aihaokeToken = pick(explicit.aihaokeToken, "SJTU_AIHAOKE_TOKEN");
  let aihaokeTicket = pick(explicit.aihaokeTicket, "SJTU_AIHAOKE_TICKET");
  const baseAihaokeDigest = tokenDigest(aihaokeToken.value + "|" + aihaokeTicket.value);

  // Use rotated rolling token/ticket when env lacks it OR when env still holds the superseded seed token.
  if (rotated) {
    const supersededSeed = !!rotated.sourceDigest && rotated.sourceDigest === baseAihaokeDigest;
    if (rotated.token && (aihaokeToken.source === "none" || supersededSeed)) {
      aihaokeToken = { value: rotated.token, source: "rotated_store" };
    }
    if (rotated.ticket && (aihaokeTicket.source === "none" || supersededSeed)) {
      aihaokeTicket = { value: rotated.ticket, source: "rotated_store" };
    }
  }

  return {
    canvasToken: canvas.value,
    aihaokeToken: aihaokeToken.value,
    aihaokeTicket: aihaokeTicket.value,
    baseAihaokeDigest,
    rotatedAihaokeToken: rotated?.token || "",
    rotatedAihaokeTicket: rotated?.ticket || "",
    sources: {
      canvas: canvas.source,
      aihaokeToken: aihaokeToken.source,
      aihaokeTicket: aihaokeTicket.source
    }
  };
}

function initialSyncState() {
  return {
    version: 2,
    transport: "http",
    auth: {
      canvas: {
        status: "unknown",
        lastVerifiedAt: null,
        expiredAt: null,
        expiredReason: null,
        reauthNotifiedAt: null,
        consecutiveAuthFailures: 0
      },
      aihaoke: {
        status: "unknown",
        lastVerifiedAt: null,
        lastRenewedAt: null,
        expiredAt: null,
        expiredReason: null,
        reauthNotifiedAt: null,
        consecutiveAuthFailures: 0
      }
    },
    lastRun: null,
    sources: {
      canvas: { lastSuccessAt: null, lastStatus: "never", lastError: null },
      learning: { lastSuccessAt: null, lastStatus: "never", lastError: null }
    }
  };
}

function loadSyncState(statePath) {
  const base = initialSyncState();
  if (!statePath || !fs.existsSync(statePath)) return base;
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, "utf8"));
    if (!raw || (raw.version !== 2 && raw.version !== 1)) return base;
    if (raw.version === 1) {
      return {
        ...base,
        auth: {
          ...base.auth,
          canvas: { ...base.auth.canvas, ...(raw.auth || {}) }
        },
        lastRun: raw.lastRun || null,
        sources: {
          canvas: { ...base.sources.canvas, ...(raw.sources?.canvas || {}) },
          learning: { ...base.sources.learning, ...(raw.sources?.learning || {}) }
        }
      };
    }
    return {
      version: 2,
      transport: "http",
      auth: {
        canvas: { ...base.auth.canvas, ...(raw.auth?.canvas || {}) },
        aihaoke: { ...base.auth.aihaoke, ...(raw.auth?.aihaoke || {}) }
      },
      lastRun: raw.lastRun || null,
      sources: {
        canvas: { ...base.sources.canvas, ...(raw.sources?.canvas || {}) },
        learning: { ...base.sources.learning, ...(raw.sources?.learning || {}) }
      }
    };
  } catch {
    return base;
  }
}

function saveSyncState(statePath, state) {
  if (!statePath) return;
  writeJsonAtomic(statePath, state);
}

function recordAuthValid(state, platform, now, { renewed = false } = {}) {
  const slot = state.auth[platform];
  if (!slot) return;
  slot.status = "valid";
  slot.lastVerifiedAt = now;
  if (renewed && "lastRenewedAt" in slot) slot.lastRenewedAt = now;
  slot.expiredAt = null;
  slot.expiredReason = null;
  slot.reauthNotifiedAt = null;
  slot.consecutiveAuthFailures = 0;
}

function recordAuthExpired(state, platform, now, reason) {
  const slot = state.auth[platform];
  if (!slot) return { shouldNotifyReauth: false };
  const shouldNotifyReauth = slot.reauthNotifiedAt === null;
  slot.status = "expired";
  if (slot.expiredAt === null) slot.expiredAt = now;
  slot.expiredReason = String(reason || "凭证已失效，需要更新授权。").slice(0, 240);
  slot.consecutiveAuthFailures = (slot.consecutiveAuthFailures || 0) + 1;
  if (shouldNotifyReauth) slot.reauthNotifiedAt = now;
  return { shouldNotifyReauth };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

function readLockInfo(lockPath) {
  try {
    return JSON.parse(fs.readFileSync(lockPath, "utf8"));
  } catch {
    return null;
  }
}

function inspectSyncLock(lockPath, staleMs = 15 * 60 * 1000) {
  if (!lockPath || !fs.existsSync(lockPath)) return { locked: false, stale: false, info: null };
  const info = readLockInfo(lockPath);
  if (!info || !Number.isInteger(info.pid)) {
    let stale = false;
    try {
      stale = Date.now() - fs.statSync(lockPath).mtimeMs > Math.min(5000, Math.max(100, staleMs));
    } catch {
      return { locked: false, stale: false, info: null };
    }
    return { locked: !stale, stale, info: null };
  }
  const alive = isPidAlive(info.pid);
  // Active holder process must never lose mutex protection due to a slow network round (>15 min).
  // Reclaim the lock only when the holder PID is confirmed no longer running.
  if (!alive) return { locked: false, stale: true, info };
  return { locked: true, stale: false, info };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function acquireSyncLock(lockPath, options = {}) {
  const mode = options.mode || "sync";
  const waitMs = Math.max(0, Number(options.waitMs || 0));
  const staleMs = Math.max(5000, Number(options.staleMs || 15 * 60 * 1000));
  const deadline = Date.now() + waitMs;
  const token = crypto.randomBytes(8).toString("hex");
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  while (true) {
    const payload = { pid: process.pid, token, mode, startedAt: Date.now() };
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(payload) + "\n", "utf8");
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        process.off("exit", release);
        try {
          const current = readLockInfo(lockPath);
          if (current && current.token === token) fs.rmSync(lockPath, { force: true });
        } catch {}
      };
      process.once("exit", release);
      return { lockPath, token, pid: process.pid, mode, startedAt: payload.startedAt, release };
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
      const status = inspectSyncLock(lockPath, staleMs);
      if (status.stale) {
        try { fs.rmSync(lockPath, { force: true }); } catch {}
        continue;
      }
      if (Date.now() < deadline) {
        await sleep(Math.min(150, deadline - Date.now()));
        continue;
      }
      const holder = status.info;
      const detail = holder ? { holderPid: holder.pid, holderMode: holder.mode, startedAt: holder.startedAt } : null;
      throw new SyncError(
        STATUS.LOCKED,
        "已有同步任务正在运行，已跳过本次执行。",
        detail
      );
    }
  }
}

const NETWORK_ERROR_RE = /ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|UND_ERR_|fetch failed|Failed to fetch|AbortError|TimeoutError|HTTP 5\d\d|HTTP 429|HTTP 408|network/i;
const AUTH_ERROR_RE = /HTTP 401|HTTP 403|未授权|凭证已失效|访问令牌无效|认证已过期/i;
const LAYOUT_ERROR_RE = /响应格式异常|分页地址异常|分页超过上限|清单缺页或重复|数据时间不正确|不支持的校园数据|学习任务缺页|非数组|未返回有效 JSON/i;

function classifyError(error, fallbackCode = STATUS.ERROR) {
  if (error instanceof SyncError) {
    return { code: error.code, reason: error.message, detail: error.detail || null };
  }
  const message = String(error?.message || error || "未知错误");
  const causeMsg = error?.cause?.message ? " (" + String(error.cause.message) + ")" : "";
  const full = message + causeMsg;
  if (AUTH_ERROR_RE.test(full)) {
    return { code: STATUS.AUTH_EXPIRED, reason: message.slice(0, 240), detail: null };
  }
  if (error?.name === "TimeoutError" || error?.name === "AbortError" || NETWORK_ERROR_RE.test(full)) {
    return { code: STATUS.NETWORK_ERROR, reason: "网络暂不可用或学校服务连接超时，已保留已有数据。", detail: full.slice(0, 240) };
  }
  if (LAYOUT_ERROR_RE.test(full)) {
    return { code: STATUS.LAYOUT_CHANGED, reason: message.slice(0, 240), detail: null };
  }
  return { code: fallbackCode, reason: message.slice(0, 240), detail: null };
}

module.exports = {
  STATUS,
  EXIT_CODES,
  SyncError,
  defaultPaths,
  writeJsonAtomic,
  tokenDigest,
  parseDotEnvFile,
  loadRotatedAihaokeSession,
  saveRotatedAihaokeSession,
  resolveCredentials,
  initialSyncState,
  loadSyncState,
  saveSyncState,
  recordAuthValid,
  recordAuthExpired,
  isPidAlive,
  inspectSyncLock,
  acquireSyncLock,
  // Backwards-compatible aliases
  inspectProfileLock: inspectSyncLock,
  acquireProfileLock: acquireSyncLock,
  classifyError
};
