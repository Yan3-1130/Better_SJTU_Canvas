"use strict";
const { readdirSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const { resolve } = require("node:path");

function testEnvironment(input) {
  return Object.fromEntries(Object.entries(input).filter(([key]) =>
    key.toUpperCase() === "CAMPUS_TEST_BROWSER" || !/^(SJTU_|CAMPUS_|DEEPSEEK_)/i.test(key)
  ));
}

function main() {
  const root = resolve(__dirname, "..");
  const ui = process.argv.includes("--ui");
  const browser = new Set(["browser.cjs", "e-process-and-ui.test.cjs"]);
  const names = readdirSync(resolve(root, "tests")).filter(name =>
    (name.endsWith(".test.cjs") || name === "collector.cjs" || browser.has(name)) &&
    browser.has(name) === ui
  ).sort();
  if (!names.length) throw new Error("未找到测试文件");
  if (ui) require.resolve("playwright");

  const result = spawnSync(process.execPath, ["--test", ...names.map(n => "tests/" + n)], {
    cwd: root, env: testEnvironment(process.env), stdio: "inherit", windowsHide: true
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

if (require.main === module) main();
module.exports = { testEnvironment };
