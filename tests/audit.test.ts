"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildAuditReport, formatAuditMarkdown, networkDegradedFunds } = require("../src/audit");

function row(overrides = {}) {
  const channel = overrides.channel || { kind: "direct", access: "all" };
  return {
    key: `${overrides.fundCode || "019441"}|CNY|A|${channel.kind}/${channel.access}|single-fund-account-daily-cumulative`,
    fundCode: "019441",
    fundName: "万家纳斯达克100指数发起式（QDII）A",
    manager: "万家基金",
    index: "nasdaq100",
    strategy: "passive",
    currency: "CNY",
    shareClass: "A",
    channel,
    status: "limited",
    limitAmount: 5,
    accountBasis: "single-fund-account-daily-cumulative",
    observedAt: "2026-12-11T00:00:00.000Z",
    effectiveDate: "2026-12-11",
    salesUrl: "https://www.wjasset.com/products/qdii/019441/index.html",
    source: { url: "https://www.wjasset.com/notice.pdf", kind: "notice", adapter: "wanjia" },
    reliability: { grade: "B", reason: "official notice event timeline; actual logged-in transaction was not tested" },
    notes: [],
    ...overrides
  };
}

function report(published, fresh, extra = {}) {
  return buildAuditReport({
    published: { observedAt: "2026-12-10T00:00:00.000Z", rows: published },
    fresh: { observedAt: "2026-12-11T00:00:00.000Z", rows: fresh, health: { status: "ok" } },
    warnings: extra.warnings || [],
    changes: [],
    noticeHealth: extra.noticeHealth || { timelines: [] },
    generatedAt: "2026-12-11T01:00:00.000Z",
    publishedSource: "https://example.test/latest.json"
  });
}

test("audit reports no findings when the independent refetch matches the published value", () => {
  const result = report([row()], [row()]);
  assert.deepEqual(result.findings, []);
  assert.equal(result.funds[0].direct, "matched");
  assert.equal(result.counts.unverified, 0);
});

test("audit renders USD limits in 美元 instead of 元", () => {
  // 012751 的额度单位是美元；审计报告若统一写“元”会把 1 美元渲染成 1 元。
  const usd = row({
    key: "012751|USD|A|direct/all|single-fund-account-daily-cumulative",
    fundCode: "012751", fundName: "建信纳斯达克100指数（QDII）A美元现汇", manager: "建信基金",
    currency: "USD", shareClass: "A", limitAmount: 1, effectiveDate: "2026-08-20",
    source: { url: "https://www.ccbfund.cn/resource/upload/notice/012751/notice.doc", kind: "notice", adapter: "ccb" }
  });
  const markdown = formatAuditMarkdown(report([usd], [usd]));
  assert.match(markdown, /标称 1 美元/);
  assert.doesNotMatch(markdown, /标称 1 元/);
  assert.match(markdown, /\| 012751 \| A \| matched \| 1 美元 \| 1 美元 \| absent \|/);
  const cny = formatAuditMarkdown(report([row()], [row()]));
  assert.match(cny, /标称 5 元/);
});

test("audit flags an amount change as an official change to verify", () => {
  const result = report([row()], [row({ limitAmount: 10, effectiveDate: "2026-12-12" })]);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].category, "official-change");
  assert.equal(result.findings[0].severity, "info");
  assert.equal(result.counts.changed, 1);
});

test("audit treats a refetch that cannot verify a published direct limit as a parse failure", () => {
  const unknown = row({ status: "unknown", limitAmount: null, effectiveDate: null, reliability: { grade: "D", reason: "page fetched but current channel limit was not safely parsed" } });
  const result = report([row()], [unknown]);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].category, "parse-failure");
  assert.equal(result.findings[0].severity, "high");
});

test("audit does not blame the parser when the fund's own quota fetch failed on the network", () => {
  const unknown = row({ status: "unknown", limitAmount: null, effectiveDate: null, reliability: { grade: "D", reason: "current official notice policy could not be verified" } });
  const result = report([row()], [unknown], { warnings: ["019441 wanjia notices: fetch failed (ETIMEDOUT)"] });
  assert.deepEqual(result.findings, []);
  assert.equal(result.counts.networkDegradedFunds, 1);
});

test("audit does not let a fee failure excuse a quota parse failure", () => {
  const unknown = row({ status: "unknown", limitAmount: null, effectiveDate: null, reliability: { grade: "D", reason: "page fetched but current channel limit was not safely parsed" } });
  const result = report([row()], [unknown], { warnings: ["019441 fees: HTTP 514"] });
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].category, "parse-failure");
  assert.equal(result.counts.networkDegradedFunds, 0);
});

test("audit flags a direct observation that disappeared from the new snapshot", () => {
  const result = report([row()], []);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].category, "coverage-gap");
  assert.equal(result.findings[0].severity, "high");
  assert.equal(result.counts.missing, 1);
});

test("audit escalates a notice timeline that is not current", () => {
  const result = report([row()], [row()], { noticeHealth: { timelines: [
    { adapter: "ccb", fundCode: "012752", latestRelevantNotice: "2026-12-11", latestParsedEvent: "2026-08-19", checkedAt: "2026-12-11T00:00:00.000Z", status: "stale" }
  ] } });
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].category, "stale-notice");
  assert.equal(result.findings[0].severity, "high");
  assert.equal(result.counts.staleNoticeTimelines, 1);
});

test("audit network attribution ignores fee and holdings warnings", () => {
  const codes = networkDegradedFunds(["012752 fees: HTTP 514", "012752 holdings: ETIMEDOUT", "012752 ccb notices: fetch failed (ETIMEDOUT)"]);
  assert.deepEqual([...codes], ["012752"]);
  assert.equal(networkDegradedFunds(["539001 fees: ENOTFOUND www.ccbfund.cn"]).size, 0);
});

test("audit spotcheck only lists trusted direct rows and is stable for the same day", () => {
  const unknown = row({ fundCode: "012752", key: "012752|CNY|C|direct/all|single-fund-account-daily-cumulative", shareClass: "C", status: "unknown", limitAmount: null, reliability: { grade: "D", reason: "x" } });
  const agency = row({ fundCode: "539001", key: "539001|CNY|A|agency/eastmoney/天天基金|single-fund-account-daily-cumulative", channel: { kind: "agency", access: "eastmoney", name: "天天基金" } });
  const first = report([row()], [row(), unknown, agency]).spotcheck.map((item) => item.fundCode);
  const second = report([row()], [row(), unknown, agency]).spotcheck.map((item) => item.fundCode);
  assert.deepEqual(first, second);
  assert.deepEqual(first, ["019441"]);
});

test("audit spotcheck prefers rows that carry a limit amount", () => {
  // 口径错位只可能发生在带金额的行上，抽检要保证金额行占多数，而不是整天抽到暂停行。
  const suspended = Array.from({ length: 6 }, (_, index) => row({
    fundCode: `1611${10 + index}`,
    key: `1611${10 + index}|CNY|A|direct/web|single-fund-account-daily-cumulative`,
    channel: { kind: "direct", access: "web" },
    status: "suspended",
    limitAmount: null
  }));
  const limited = Array.from({ length: 2 }, (_, index) => row({
    fundCode: `01944${index + 1}`,
    key: `01944${index + 1}|CNY|A|direct/all|single-fund-account-daily-cumulative`,
    limitAmount: index === 0 ? 5 : 50
  }));
  const items = report(limited, [...suspended, ...limited]).spotcheck;
  assert.equal(items.length, 5);
  assert.equal(items.filter((item) => typeof item.amount === "number").length, 2);
});

test("audit markdown carries the headline counts and the spotcheck instruction", () => {
  const markdown = formatAuditMarkdown(report([row()], [row({ limitAmount: 10 })]));
  assert.match(markdown, /# 数据自检报告 2026-12-11/);
  assert.match(markdown, /线上快照：2026-12-10T00:00:00.000Z/);
  assert.match(markdown, /证据抽检/);
  assert.match(markdown, /019441/);
});

test("audit flags duplicate rows in the published snapshot as a high finding", () => {
  // 2026-12-12 的线上快照里 019737 是 101 行：同一个 observation key 有沿用行和本轮新行两条。
  const carried = row({ fundCode: "019737", key: "019737|CNY|C|direct/web|single-fund-account-daily-cumulative", shareClass: "C", channel: { kind: "direct", access: "web" }, observedAt: "2026-12-12T03:03:39.198Z", carriedForward: true });
  const fresh = row({ fundCode: "019737", key: "019737|CNY|C|direct/web|single-fund-account-daily-cumulative", shareClass: "C", channel: { kind: "direct", access: "web" }, observedAt: "2026-12-12T05:59:53.435Z" });
  const result = buildAuditReport({
    published: { observedAt: "2026-12-12T05:59:53.435Z", rows: [carried, fresh] },
    fresh: { observedAt: "2026-12-14T00:00:00.000Z", rows: [row({ fundCode: "019737", key: "019737|CNY|C|direct/web|single-fund-account-daily-cumulative", shareClass: "C", channel: { kind: "direct", access: "web" }, observedAt: "2026-12-14T00:00:00.000Z" })], health: { status: "ok" } },
    warnings: [],
    changes: [],
    noticeHealth: { timelines: [] },
    generatedAt: "2026-12-14T01:00:00.000Z"
  });
  assert.equal(result.counts.duplicateRows, 1);
  assert.equal(result.counts.unverified, 0);
  const duplicate = result.findings.filter((finding) => finding.category === "duplicate-row");
  assert.equal(duplicate.length, 1);
  assert.equal(duplicate[0].severity, "high");
  assert.equal(duplicate[0].fundCode, "019737");
  const markdown = formatAuditMarkdown(result);
  assert.match(markdown, /高危差异 1 条/);
  assert.match(markdown, /重复行 1/);
});

test("audit does not report a duplicate when the snapshot has one row per channel", () => {
  const result = report([row()], [row()]);
  assert.equal(result.counts.duplicateRows, 0);
  assert.equal(result.findings.filter((finding) => finding.category === "duplicate-row").length, 0);
});