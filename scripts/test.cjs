"use strict";
const { readdirSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const { resolve } = require("node:path");

const root = resolve(__dirname, "..");
const ui = process.argv.includes("--ui");
const browser = new Set(["browser.cjs", "e-process-and-ui.test.cjs"]);
const names = readdirSync(resolve(root, "tests")).filter(name =>
  (name.endsWith(".test.cjs") || name === "collector.cjs" || browser.has(name)) &&
  browser.has(name) === ui
).sort();
if (!names.length) throw new Error("未找到测试文件");
if (ui) require.resolve("playwright");

// Mock servers and fixtures own their test configuration.
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(SJTU_|CAMPUS_|DEEPSEEK_)/i.test(key)) delete env[key];
}
const result = spawnSync(process.execPath, ["--test", ...names.map(n => "tests/" + n)], {
  cwd: root, env, stdio: "inherit", windowsHide: true
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
