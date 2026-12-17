"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { collectEastmoney, parseEastmoneyTrade } = require("../src/agency");

function contextFor(file) {
  const html = fs.readFileSync(path.join(__dirname, "fixtures", file));
  return {
    observedAt: "2026-12-17T00:00:00.000Z", warnings: [], timeoutMs: 10,
    fetchResource: async (url) => ({ bytes: html, contentType: "text/html", finalUrl: url })
  };
}

const fund = { code: "021778", name: "广发纳斯达克100ETF联接（QDII）F", manager: "广发基金", currency: "CNY", shareClass: "F", strategy: "passive" };

test("platform not carrying a share class is not the same as a suspended fund", async () => {
  const rows = await collectEastmoney(fund, contextFor("eastmoney-021778-not-sold.html"));
  assert.equal(rows.status, "not-sold");
  assert.equal(rows.limitAmount, null);
  assert.equal(rows.reliability.grade, "B");
  assert.match(rows.reliability.reason, /does not offer this share class/);
  assert.match(rows.notes[0], /does not sell this share class/);
});

test("a fund-level suspension stays suspended even when the platform also shows the not-sold banner", async () => {
  const rows = await collectEastmoney({ ...fund, code: "000055", currency: "USD" }, contextFor("eastmoney-000055-suspended-not-sold.html"));
  assert.equal(rows.status, "suspended");
  assert.equal(rows.limitAmount, null);
});

test("a normally distributed fund keeps its limit amount", async () => {
  const rows = await collectEastmoney({ ...fund, code: "270042", shareClass: "A" }, contextFor("eastmoney-270042-limited.html"));
  assert.equal(rows.status, "limited");
  assert.equal(rows.limitAmount, 5);
  assert.equal(rows.reliability.grade, "B");
});

test("an unparseable sales page stays unknown and D", async () => {
  const context = {
    observedAt: "2026-12-17T00:00:00.000Z", warnings: [], timeoutMs: 10,
    fetchResource: async (url) => ({ bytes: Buffer.from("<html>layout changed</html>"), contentType: "text/html", finalUrl: url })
  };
  const rows = await collectEastmoney(fund, context);
  assert.equal(rows.status, "unknown");
  assert.equal(rows.reliability.grade, "D");
});

test("trade status is read from the trade cell, not from the banner that follows it", () => {
  assert.deepEqual(parseEastmoneyTrade("交易状态： 限大额 开放赎回 该基金暂不开放购买，你可"), { status: "limited", notSold: true });
  assert.deepEqual(parseEastmoneyTrade("交易状态： 暂停申购 开放赎回 该基金暂不开放购买，你可"), { status: "suspended", notSold: true });
  assert.deepEqual(parseEastmoneyTrade("交易状态： 限大额 ( 单日累计购买上限5.00元 ) 开放赎回"), { status: "limited", notSold: false });
  assert.deepEqual(parseEastmoneyTrade("交易状态： 开放申购 开放赎回"), { status: "open", notSold: false });
  assert.deepEqual(parseEastmoneyTrade("没有交易状态字样"), { status: "unknown", notSold: false });
});
