"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { saveRun } = require("../src/store");

function payload(overrides = {}) {
  return {
    observedAt: "2026-12-15T02:20:00.000Z",
    snapshot: { observedAt: "2026-12-15T02:20:00.000Z" },
    rows: [], fees: [], holdings: [], changes: [],
    warnings: ["016055 fees: HTTP 514", "270042 holdings: holdings payload was not safely parsed"],
    ...overrides
  };
}

test("每条抓取告警写进运行日志，而不是塞回页面", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qdii-store-"));
  saveRun(dir, payload());
  const log = fs.readFileSync(path.join(dir, "latest.warnings.log"), "utf8");
  assert.match(log, /^# 2026-12-15T02:20:00\.000Z warnings=2/);
  assert.match(log, /016055 fees: HTTP 514/);
  assert.match(log, /270042 holdings: holdings payload was not safely parsed/);
  const html = fs.readFileSync(path.join(dir, "latest.html"), "utf8");
  assert.doesNotMatch(html, /HTTP 514/);
  assert.match(html, /class="fetch-status"/);
});

test("没有告警时日志只留一行计数，页面不出现抓取提示", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qdii-store-empty-"));
  saveRun(dir, payload({ warnings: [] }));
  const log = fs.readFileSync(path.join(dir, "latest.warnings.log"), "utf8");
  assert.equal(log.trim(), "# 2026-12-15T02:20:00.000Z warnings=0");
  assert.doesNotMatch(fs.readFileSync(path.join(dir, "latest.html"), "utf8"), /class="fetch-status"/);
});
