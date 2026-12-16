"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { mergeEventCache, readEventCache, readProcessedSources, reduceLimitEvents, updateNoticeTimeline } = require("../src/notice-events");

function event(overrides = {}) {
  return { fundCode: "270042", shareClass: "A", currency: "CNY", channel: { kind: "direct", access: "all" },
    action: "set-limit", amount: 50, effectiveAt: "2026-09-01", publishedAt: "2026-08-30",
    sourceUrl: "https://www.gffunds.com.cn/notice.pdf", sourceAdapter: "gf", ...overrides };
}

test("reduces a chronological notice event timeline", () => {
  const result = reduceLimitEvents([
    event(),
    event({ action: "suspend-all", amount: null, effectiveAt: "2026-09-02", sourceUrl: "https://www.gffunds.com.cn/suspend.pdf" }),
    event({ action: "resume", amount: null, effectiveAt: "2026-09-03", sourceUrl: "https://www.gffunds.com.cn/resume.pdf" }),
    event({ amount: 10, effectiveAt: "2026-09-04", sourceUrl: "https://www.gffunds.com.cn/latest.pdf" })
  ]);
  assert.equal(result.conflict, null);
  assert.equal(result.state.status, "limited");
  assert.equal(result.state.limitAmount, 10);
});

test("rejects conflicting limits with the same effective date", () => {
  const result = reduceLimitEvents([event(), event({ amount: 10, sourceUrl: "https://www.gffunds.com.cn/other.pdf" })]);
  assert.match(result.conflict, /conflicting limits/);
  assert.equal(result.state, null);
});

test("event cache persists history and replaces a re-parsed source", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "qdii-events-"));
  try {
    mergeEventCache(root, "gf", "270042", [event()], "2026-09-01T00:00:00Z");
    mergeEventCache(root, "gf", "270042", [event({ amount: 10, effectiveAt: "2026-09-02" })], "2026-09-02T00:00:00Z");
    const cached = readEventCache(root, "gf", "270042");
    assert.equal(cached.length, 1);
    assert.equal(cached[0].amount, 10);
    assert.equal(cached[0].effectiveAt, "2026-09-02");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("resume events do not inherit the prior numeric limit", () => {
  const result = reduceLimitEvents([event(), event({ action: "resume", amount: null, effectiveAt: "2026-09-02", sourceUrl: "https://www.gffunds.com.cn/resume.pdf" })]);
  assert.equal(result.state.status, "unknown");
  assert.equal(result.state.limitAmount, null);
});

test("confirmation events preserve the restriction and refresh its evidence", () => {
  const confirmation = event({ action: "confirm-restriction", amount: null, effectiveAt: "2026-10-29", publishedAt: "2026-10-29", sourceUrl: "https://www.gffunds.com.cn/confirm.pdf" });
  const result = reduceLimitEvents([event({ action: "suspend-all", amount: null }), confirmation]);
  assert.equal(result.state.status, "suspended");
  assert.equal(result.state.limitAmount, null);
  assert.equal(result.state.event.sourceUrl, confirmation.sourceUrl);
});

test("a 继续暂停 reminder keeps the original restriction start date", () => {
  // 广发 2026-11-26 提示性公告只说“继续暂停”，没有起始日；真实暂停自 2026-09-10 起。
  const suspend = event({ action: "suspend-all", amount: null, effectiveAt: "2026-09-10", publishedAt: "2026-09-10", sourceUrl: "https://www.gffunds.com.cn/suspend-usd.pdf" });
  const reminder = event({ action: "confirm-restriction", amount: null, effectiveAt: "2026-11-26", publishedAt: "2026-11-26", sourceUrl: "https://www.gffunds.com.cn/continue.pdf" });
  const result = reduceLimitEvents([suspend, reminder]);
  assert.equal(result.state.status, "suspended");
  assert.equal(result.state.since, "2026-09-10");
  assert.equal(result.state.event.sourceUrl, reminder.sourceUrl);
  // 一条孤立的“继续暂停”没有可继承的起始日，只能保持 unknown。
  const lonely = reduceLimitEvents([reminder]);
  assert.equal(lonely.state.status, "unknown");
});

test("event cache remembers rejected sources without creating events", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "qdii-rejected-"));
  try {
    const rejected = "https://www.gffunds.com.cn/rejected.pdf";
    mergeEventCache(root, "gf", "270042", [], "2026-09-01T00:00:00Z", () => true, [rejected]);
    assert.deepEqual(readEventCache(root, "gf", "270042"), []);
    assert.deepEqual(readProcessedSources(root, "gf", "270042"), [rejected]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("timeline retries sources after the parser cache version changes", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "qdii-retry-"));
  try {
    const url = "https://www.gffunds.com.cn/retry.pdf";
    mergeEventCache(root, "gf", "270042", [], "2026-09-01T00:00:00Z", () => true, [url]);
    let fetched = 0;
    const context = { observedAt: "2026-10-01T00:00:00Z", warnings: [], timeoutMs: 10, eventCacheDir: root,
      noticeHealth: { candidatesDiscovered: 0, newNotices: 0, parsedNotices: 0, rejectedNotices: 0, conflicts: 0, cacheFallbacks: 0, staleTimelines: 0, timelines: [] },
      fetchResource: async () => { fetched += 1; return { bytes: Buffer.from(""), contentType: "text/html", finalUrl: url }; } };
    const adapter = { id: "gf", allowedHosts: ["gffunds.com.cn"], salesUrl: () => "https://www.gffunds.com.cn/fund",
      parseResource: async () => [{ fundCode: "270042", currency: "CNY", shareClass: "A", channel: { kind: "direct", access: "all" }, status: "suspended", limitAmount: null, effectiveDate: "2026-09-02" }] };
    const fund = { code: "270042", name: "广发纳指", manager: "广发基金", adapter: "gf", currency: "CNY", shareClass: "A" };
    await updateNoticeTimeline({ adapter, fund, context, candidates: [{ manager: "广发基金", title: "暂停申购", url, publishedAt: "2026-09-02", fundCodes: [], currencyScope: "CNY", shareClasses: [], eventHint: "suspend-all", cacheKey: `${url}#v2` }] });
    assert.equal(fetched, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("timeline preserves the notice article page alongside the document URL", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "qdii-page-"));
  try {
    const documentUrl = "https://fund.chinaamc.com/upload/notice.pdf";
    const pageUrl = "https://fund.chinaamc.com/c/2026-07-21/994290.shtml";
    const context = { observedAt: "2026-10-31T00:00:00Z", warnings: [], timeoutMs: 10, eventCacheDir: root,
      fetchResource: async () => ({ bytes: Buffer.from(""), contentType: "text/html", finalUrl: documentUrl }) };
    const adapter = { id: "chinaamc", allowedHosts: ["chinaamc.com"], salesUrl: () => "https://fund.chinaamc.com/fund/005698/index.shtml",
      parseResource: async () => [{ fundCode: "005698", currency: "CNY", shareClass: "A", channel: { kind: "direct", access: "all" }, status: "limited", limitAmount: 10000, effectiveDate: "2026-07-21" }] };
    const fund = { code: "005698", name: "华夏全球科技先锋混合（QDII）A人民币", manager: "华夏基金", adapter: "chinaamc", currency: "CNY", shareClass: "A" };
    const result = await updateNoticeTimeline({ adapter, fund, context, candidates: [{ manager: "华夏基金", title: "调整申购上限", url: documentUrl, pageUrl, publishedAt: "2026-07-21", fundCodes: [], currencyScope: "CNY", shareClasses: [], eventHint: "unknown" }] });
    assert.equal(result.source.url, documentUrl);
    assert.equal(result.source.pageUrl, pageUrl);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("timeline refuses an old event when the newest relevant notice failed", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "qdii-stale-"));
  try {
    mergeEventCache(root, "gf", "270042", [event()], "2026-09-01T00:00:00Z");
    const context = { observedAt: "2026-10-01T00:00:00Z", warnings: [], timeoutMs: 10, eventCacheDir: root,
      noticeHealth: { candidatesDiscovered: 0, newNotices: 0, parsedNotices: 0, rejectedNotices: 0, conflicts: 0, cacheFallbacks: 0, staleTimelines: 0, timelines: [] },
      fetchResource: async () => { throw new Error("unparseable"); } };
    const adapter = { id: "gf", allowedHosts: ["gffunds.com.cn"], salesUrl: () => "https://www.gffunds.com.cn/fund",
      parseResource: async () => [] };
    const fund = { code: "270042", name: "广发纳指", manager: "广发基金", adapter: "gf", currency: "CNY", shareClass: "A" };
    const result = await updateNoticeTimeline({ adapter, fund, context, candidates: [{ manager: "广发基金", title: "新公告", url: "https://www.gffunds.com.cn/new.pdf", publishedAt: "2026-09-02", fundCodes: [], currencyScope: "CNY", shareClasses: [], eventHint: "unknown" }] });
    assert.equal(result.status, "unknown");
    assert.equal(result.reliability.grade, "D");
    assert.equal(result.source.url, "https://www.gffunds.com.cn/new.pdf");
    assert.ok(context.warnings.some((warning) => warning.includes("latest relevant notice")));
    assert.equal(context.noticeHealth.staleTimelines, 1);
    assert.deepEqual(context.noticeHealth.timelines[0], {
      adapter: "gf",
      fundCode: "270042",
      latestRelevantNotice: "2026-09-02",
      latestParsedEvent: "2026-08-30",
      checkedAt: "2026-10-01T00:00:00Z",
      status: "stale"
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("timeline marks the index unavailable when only cached events were checked", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "qdii-unavailable-"));
  try {
    mergeEventCache(root, "gf", "270042", [event()], "2026-09-01T00:00:00Z");
    const context = { observedAt: "2026-10-01T00:00:00Z", warnings: [], timeoutMs: 10, eventCacheDir: root,
      noticeHealth: { candidatesDiscovered: 0, newNotices: 0, parsedNotices: 0, rejectedNotices: 0, conflicts: 0, cacheFallbacks: 1, staleTimelines: 0, timelines: [] },
      fetchResource: async () => { throw new Error("not called"); } };
    const adapter = { id: "gf", allowedHosts: ["gffunds.com.cn"], salesUrl: () => "https://www.gffunds.com.cn/fund" };
    const fund = { code: "270042", name: "广发纳指", manager: "广发基金", adapter: "gf", currency: "CNY", shareClass: "A" };
    const result = await updateNoticeTimeline({ adapter, fund, context, candidates: [], indexChecked: false });
    assert.equal(result.status, "unknown");
    assert.equal(result.reliability.grade, "D");
    assert.equal(context.noticeHealth.timelines[0].status, "unavailable");
    assert.equal(context.noticeHealth.timelines[0].checkedAt, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a verified future change starts on its effective date in China", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "qdii-future-"));
  try {
    const url = "https://www.gffunds.com.cn/future.pdf";
    const old = event();
    const future = event({ amount: 5, effectiveAt: "2026-09-10", publishedAt: "2026-09-08", sourceUrl: url });
    mergeEventCache(root, "gf", "270042", [old], "2026-09-01T00:00:00Z");
    const adapter = { id: "gf", allowedHosts: ["gffunds.com.cn"], salesUrl: () => url,
      parseResource: async () => [{ ...future, status: "limited", limitAmount: future.amount, effectiveDate: future.effectiveAt }] };
    const fund = { code: "270042", currency: "CNY", shareClass: "A" };
    const context = { observedAt: "2026-09-09T15:59:59Z", warnings: [], eventCacheDir: root,
      fetchResource: async () => ({ bytes: Buffer.from(""), contentType: "text/html", finalUrl: url }) };
    const candidates = [{ url, publishedAt: "2026-09-08", fundCodes: [], shareClasses: [], currencyScope: "CNY", eventHint: "unknown" }];
    assert.equal((await updateNoticeTimeline({ adapter, fund, context, candidates })).limitAmount, 50);
    context.observedAt = "2026-09-09T16:00:00Z";
    assert.equal((await updateNoticeTimeline({ adapter, fund, context, candidates })).limitAmount, 5);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
