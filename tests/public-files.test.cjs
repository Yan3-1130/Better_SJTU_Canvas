"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { inspect } = require("../scripts/check-public.cjs");
const empty = Buffer.alloc(0);

test("公开范围检查拦截本机配置、校园快照、历史资料和浏览器记录", () => {
  for (const name of [".env.local", "nested/.env", "test.env", "private/a", "out/learning-bulletin-31.json",
    "records/personal-state.json", ".playwright-mcp/sample.png", "tasks/SYNC-001-A.md", "docs/Canvas接入记录.md",
    "cache/a.har", "out/校园消息.json", "snapshot.ics", "key.pem"]) {
    assert.ok(inspect(name, empty), name);
  }
});

test("公开范围检查识别改名后的密钥并且不在诊断中回显内容", () => {
  for (const sample of ["sk-" + "x".repeat(24), "SJTU_CANVAS_TOKEN=" + "x".repeat(30),
    "ghp_" + "x".repeat(40), "-----BEGIN " + "PRIVATE KEY-----"]) {
    const warning = inspect("docs/example.md", Buffer.from(sample));
    assert.ok(warning && !warning.includes(sample));
  }
  assert.equal(inspect("tests/demo.test.cjs", Buffer.from("SJTU_CANVAS_TOKEN=MOCK_EXAMPLE_TOKEN")), null);
  assert.equal(inspect("README.md", Buffer.from("SJTU_CANVAS_TOKEN=在本机配置")), null);
});
