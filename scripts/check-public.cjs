"use strict";
// Read the Git index, including partially staged files. Never read untracked files.
const { execFileSync } = require("node:child_process");
const { resolve } = require("node:path");
const root = resolve(__dirname, "..");
const git = (...args) => execFileSync("git", args, {
  cwd: root, maxBuffer: 16 * 1024 * 1024, windowsHide: true
});
const privateFile = /(?:^|\/)(?:private|\.playwright-mcp|CampusTimeline|node_modules|\.worktrees|test-results|playwright-report|coverage)(?:\/|$)|(?:^|\/)(?:\.env(?:\..*)?|(?:personal-state|sync-state|daemon-status|aihaoke-session|aihaoke-mapping|canvas|learning(?:-.*)?|\.campus-rollback|校园消息)\.json|我的校园时间轴\.html)$|(?:\.lock\.json|\.(?:env|log|har|ics|pem|key|pfx|tmp))$/i;
const history = /^(?:tasks\/SYNC-001.*\.md|docs\/(?:Canvas接入记录|决策记录|第一版产品需求|项目地图|技术验证计划|界面风格参考)\.md|docs\/(?:桌面预览|手机宽度预览)\.png)$/i;
const tokens = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|\b(?:github_pat_[\w]{28,}|gh[pousr]_[\w]{30,}|sk-[\w-]{20,}|\d+~[\w~-]{30,}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{12,})/;
const assignments = /\b(?:SJTU_(?:CANVAS_TOKEN|AIHAOKE_(?:TOKEN|TICKET))|DEEPSEEK_API_KEY)["']?\s*[:=]\s*["']?([A-Za-z0-9_.~+/-]{12,})/gi;
function inspect(name, bytes) {
  if (privateFile.test(name) || history.test(name)) return "本机文件或历史记录";
  if (bytes.length > 2 * 1024 * 1024) return "超过公开文件检查上限，请单独评估";
  if (bytes.includes(0)) {
    return name === "app/icon.png" && bytes.subarray(0,8).toString("hex") === "89504e470d0a1a0a"
      ? null : "二进制文件需单独审核";
  }
  const content = bytes.toString("utf8");
  if (tokens.test(content)) return "疑似密钥或票据";
  for (const [, value] of content.matchAll(assignments)) {
    if (name.startsWith("tests/") && /^(?:MOCK|CLI_SECRET|FAKE|TEST)_/.test(value)) continue;
    return "疑似凭证配置";
  }
  return null;
}

function main() {
  const entries = git("ls-files", "--stage", "-z").toString("utf8").split("\0").filter(Boolean);
  if (!entries.length) throw new Error("没有可核对的索引文件");
  let problems = 0;
  for (const line of entries) {
    const sep = line.indexOf("\t");
    const [mode, oid, stage] = line.slice(0,sep).split(" ");
    const name = line.slice(sep+1);
    let reason;
    if (stage !== "0" || !/^100(644|755)$/.test(mode)) reason = "冲突、符号链接或外部仓库";
    else if (privateFile.test(name) || history.test(name)) reason = "本机文件或历史记录";
    else reason = inspect(name, git("cat-file","blob",oid));
    if (reason) {
      console.error(JSON.stringify(name) + " · " + reason);
      problems++;
    }
  }
  if (problems) process.exitCode = 1;
  else console.log("公开范围检查通过，共 " + entries.length + " 个索引文件。仍须人工复核差异。");
}
if (require.main === module) main();
module.exports = { inspect };
