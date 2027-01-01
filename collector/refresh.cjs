"use strict";
// Zero-browser, pure-HTTP CLI entrypoint for Campus Timeline.
// Zero Chrome / zero Playwright dependencies. Works identically on Windows, Linux, and cloud servers.
//
// Modes:
//   --sync    : Pure-HTTP single-round background sync (no popup, suitable for schedulers)
//   --check   : Pure-HTTP credential verification & AI 好课 rolling ticket renewal
//   --open    : Open generated local timeline HTML explicitly
//   --status  : Print sanitized auth, credential-source, lock, and last-sync status (no network)
//   (no flag) : Manual refresh — pure-HTTP sync, then open local timeline HTML unless --no-open

const fs = require("node:fs");
const path = require("node:path");
const {
  STATUS,
  EXIT_CODES,
  checkAuth,
  syncOnce,
  openResult,
  getStatus
} = require("./sync.cjs");
const { defaultPaths } = require("./session.cjs");
const { inspectDaemonLock, DAEMON_LOCK_FILE } = require("./daemon.cjs");
const { PERSONAL_STATE_FILE, createStateStore } = require("./store.cjs");

function parseArgs(argv) {
  const args = new Set();
  const values = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--state-dir" && argv[i + 1]) {
      values.stateDir = argv[++i];
    } else if ((token === "--dotenv" || token === "--env-file") && argv[i + 1]) {
      values.envFile = argv[++i];
    } else {
      args.add(token);
    }
  }
  const has = (...names) => names.some(n => args.has(n));
  let mode = "default";
  if (has("--help", "-h", "help")) mode = "help";
  else if (has("--check", "--auth", "check")) mode = "check";
  else if (has("--sync", "sync")) mode = "sync";
  else if (has("--open", "open")) mode = "open";
  else if (has("--status", "status")) mode = "status";

  return {
    mode,
    json: has("--json"),
    forceProbe: has("--force", "--force-probe"),
    dryRun: has("--dry-run"),
    noOpen: has("--no-open"),
    skipLearning: has("--skip-learning"),
    discoverAihaoke: has("--discover-ai"),
    ...values
  };
}

function printHelp() {
  console.log([
    "校园时间轴 · 纯 HTTP 零浏览器采集命令行",
    "",
    "用法：node collector/refresh.cjs [模式] [选项]",
    "",
    "模式：",
    "  (无参数)      手动刷新：纯 HTTP 同步后打开本地时间轴网页（可用 --no-open 关闭自动打开）",
    "  --sync        后台单轮同步（零浏览器、不弹窗、不自动打开网页，适合定时任务或云端部署）",
    "  --check       校验证书/令牌有效性并自动刷新 AI 好课滚动续期票据",
    "  --open        主动打开已生成的本地时间轴网页",
    "  --status      查看脱敏后的配置、认证与最近一次同步状态（不发起网络请求）",
    "",
    "选项：",
    "  --force       忽略过期防重复短路，强制重新请求校验",
    "  --dry-run     仅读取和校验，不写入 private/ 快照文件",
    "  --json        输出脱敏 JSON 结果（适合上层服务或定时调度解析）",
    "  --skip-learning  本次仅同步 Canvas，跳过 AI 好课",
    "  --discover-ai    同步时同时通过 Canvas LTI 纯 HTTP 扫描全部在读课程的 AI 好课开通状态",
    "  --no-open     默认模式下完成后不自动打开结果页",
    "  --state-dir <目录>   指定状态、锁与续期票据目录",
    "  --dotenv <文件>      指定本地私有环境变量文件（默认读取根目录 .env）",
    "",
    "凭证环境变量（也可由未来统一设置工具通过代码参数 credentials 注入）：",
    "  SJTU_CANVAS_TOKEN    交大 Canvas 个人访问令牌（账户 → 设置 → 已批准的集成）",
    "  SJTU_AIHAOKE_TOKEN   交大 AI 好课访问令牌（可选，配置后自动换取滚动续期票据）",
    "  SJTU_AIHAOKE_TICKET  交大 AI 好课自动续期票据（可选）"
  ].join("\n"));
}

// Per-course details are for the local snapshot and in-process consumer only.
function printSummary(result) {
  const internal = new Set(["statePath","lastFailedDigest","discovery","courses","output","path","detail"]);
  console.log(JSON.stringify(result,(key,value)=>internal.has(key)?undefined:value,2));
}

function printHumanSyncResult(result) {
  if (result.dryRun) console.log("本次为试跑，未写入业务快照。");
  if (result.status === STATUS.OK) {
    const aiPart = result.learning.status === STATUS.CONFIG_MISSING
      ? "AI 好课未配置"
      : result.learning.status==="skipped" ? "本轮跳过 AI 好课"
      : `AI 好课班级 ${result.learning.courses.length}，确认空任务 ${result.learning.taskEmptyCount}，确认空公告 ${result.learning.bulletinEmptyCount}` +
        (result.learning.renewed ? "（已自动续期）" : "");
    console.log(`同步完成（纯 HTTP 零浏览器，Canvas 课程=${result.canvas.courseCount}，${aiPart}）。`);
    return;
  }
  if (result.status === STATUS.PARTIAL) {
    console.warn(`部分完成：${result.reason}`);
    if (result.canvas.reason) console.warn(result.canvas.reason);
    if (result.learning?.reason) console.warn(result.learning.reason);
    if (result.learning.failureCount) console.warn(`AI 好课有 ${result.learning.failureCount} 份任务或公告清单未更新。`);
    return;
  }
  if (result.status === STATUS.CONFIG_MISSING) {
    console.error(`尚未配置凭证：${result.reason}`);
    console.error("请在交大 Canvas「账户 → 设置 → 已批准的集成」生成个人访问令牌并配置 SJTU_CANVAS_TOKEN。");
    return;
  }
  if (result.status === STATUS.AUTH_EXPIRED) {
    if (result.shouldNotifyReauth) {
      console.warn(`凭证已失效：${result.reason} 请更新对应访问令牌后重试（已有快照已保留）。`);
    } else {
      console.warn(`等待更新凭证：${result.reason}（此前已提示过，已有快照已保留。）`);
    }
    return;
  }
  console.error(`未完成同步 [${result.status}]：${result.reason} 已有快照没有被清空。`);
}

async function runCli(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const shared = {
    stateDir: opts.stateDir,
    envFile: opts.envFile,
    log: opts.json ? () => {} : msg => console.log(msg)
  };

  if (opts.mode === "help") {
    printHelp();
    return { exitCode: 0 };
  }

  if (opts.mode === "status") {
    const status = getStatus(shared);
    if (opts.json) {
      printSummary(status);
    } else {
      console.log("运行方式：纯 HTTP（零浏览器）");
      console.log(`Canvas 凭证：${status.credentials.canvasConfigured ? `已配置 (${status.credentials.canvasSource})` : "未配置"} · 认证=${status.auth.canvas.status}`);
      console.log(`AI 好课凭证：${status.credentials.aihaokeConfigured ? `已配置 (${status.credentials.aihaokeTokenSource}/${status.credentials.aihaokeTicketSource})` : "未配置"} · 认证=${status.auth.aihaoke.status}`);
      console.log(`并发锁：${status.lock.locked ? `占用中 (PID ${status.lock.holderPid}, ${status.lock.holderMode})` : "空闲"}`);
      console.log(`Canvas 最近成功：${status.sources.canvas.lastSuccessAt ? new Date(status.sources.canvas.lastSuccessAt).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai"}) : "无"}`);
      console.log(`AI 好课最近成功：${status.sources.learning.lastSuccessAt ? new Date(status.sources.learning.lastSuccessAt).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai"}) : "无"}`);
      const dLock = inspectDaemonLock(path.join(defaultPaths(shared).stateDir, DAEMON_LOCK_FILE));
      console.log(`后台守护进程：${dLock.running ? `运行中 (PID ${dLock.info.pid})` : "未运行（可执行 node collector/daemon.cjs start 开启自动同步与本机提醒）"}`);
      if (status.lastRun) console.log(`最近一次运行：[${status.lastRun.status}] ${status.lastRun.reason}`);
    }
    return { exitCode: 0, result: status };
  }

  if (opts.mode === "open") {
    const opened = openResult();
    if (opts.json) printSummary(opened);
    else if (!opened.ok) console.error(opened.reason);
    else console.log(`已定位结果文件：${opened.path}`);
    return { exitCode: opened.ok ? 0 : 1, result: opened };
  }

  if (opts.mode === "check") {
    const res = await checkAuth({ ...shared, dryRun: opts.dryRun });
    if (opts.json) {
      printSummary(res);
    } else {
      console.log(`Canvas 凭证：[${res.canvas.status}] ${res.canvas.reason || "有效"}`);
      console.log(`AI 好课凭证：[${res.aihaoke.status}] ${res.aihaoke.reason || (res.aihaoke.renewed ? "已自动续期且有效" : "有效")}`);
    }
    return { exitCode: EXIT_CODES[res.status] ?? 1, result: res };
  }

  const paths = defaultPaths(shared);
  const hasPersonalStore = !opts.dryRun && fs.existsSync(path.join(paths.stateDir, PERSONAL_STATE_FILE));
  const res = await syncOnce({
    ...shared,
    forceProbe: opts.mode === "default" ? true : opts.forceProbe,
    dryRun: opts.dryRun,
    skipLearning: opts.skipLearning,
    discoverAihaoke: opts.discoverAihaoke,
    onPacks: hasPersonalStore ? async packs => {
      const store = createStateStore({ stateDir: paths.stateDir });
      await store.applyPacks(packs, Date.now());
    } : undefined
  });

  if (opts.json) printSummary(res);
  else printHumanSyncResult(res);

  if (opts.mode === "default" && !opts.noOpen && !opts.dryRun && res.built && res.output) {
    openResult({ outputPath: res.output });
  }
  return { exitCode: EXIT_CODES[res.status] ?? 1, result: res };
}

async function main() {
  const { exitCode } = await runCli(process.argv.slice(2));
  if (exitCode) process.exitCode = exitCode;
}

if (require.main === module) {
  main().catch(() => {
    console.error("未完成更新，已有快照没有被清空。");
    process.exitCode = 1;
  });
}

module.exports = {
  checkAuth,
  syncOnce,
  openResult,
  getStatus,
  parseArgs,
  runCli
};
