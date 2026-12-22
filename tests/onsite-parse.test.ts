"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { beijingDateOf, parseEastmoneyNav, parseEastmoneyQuote, parseSseSnapshot, parseSzseQuote } = require("../src/onsite/parse");

function fixture(name) {
  return fs.readFileSync(path.join(__dirname, "fixtures", "onsite", name), "utf8");
}

test("parses a Shanghai snapshot fixture with the fixed select order", () => {
  // 真实抓取：2026-12-22 10:24:56。`select` 里昨收必须写 `prev_close`，写 `preclose` 会静默返回 null。
  const quote = parseSseSnapshot(fixture("sse-snap-513650.json"), "513650");
  assert.ok(quote);
  assert.equal(quote.name, "标普ETF");
  assert.equal(quote.last, 1.923);
  assert.equal(quote.price, 1.923);
  assert.equal(quote.preclose, 1.916);
  assert.equal(quote.iopv, 1.7771);
  assert.equal(quote.refNav, 1.7771);
  assert.equal(quote.refNavKind, "iopv");
  assert.equal(quote.volume, 70537820);
  assert.equal(quote.amount, 135693352);
  assert.equal(quote.noTrade, false);
  assert.equal(quote.date, "20261222");
  assert.equal(quote.time, "10:24:56");
  assert.equal(quote.priceDate, "2026-12-22");
  assert.equal(quote.priceAt, "2026-12-22T10:24:56+08:00");
});

test("a legacy Shanghai snapshot whose prev_close slot is null still parses the traded price", () => {
  // 2026-10-30 的真实抓取：那时 `select` 用的是 `preclose`，昨收位永远是 null。
  const quote = parseSseSnapshot(fixture("sse-snap-513100.json"), "513100");
  assert.equal(quote.price, 2.239);
  assert.equal(quote.preclose, null);
});

test("a Shanghai snapshot for a different fund code is rejected", () => {
  assert.equal(parseSseSnapshot(fixture("sse-snap-513650.json"), "513500"), null);
});

test("a Shanghai snapshot with missing or non-finite fields is rejected", () => {
  assert.equal(parseSseSnapshot(JSON.stringify({ code: "513100", date: 20261030, time: 162902 }), "513100"), null);
  assert.equal(parseSseSnapshot(JSON.stringify({ code: "513100", date: 20261030, time: 162902, snap: ["纳指ETF", null, null, 1.966, null, null, null, 1, 1] }), "513100"), null);
  assert.equal(parseSseSnapshot(JSON.stringify({ code: "513100", date: 20261030, time: 162902, snap: ["纳指ETF", "abc", null, 1.966, null, null, null, 1, 1] }), "513100"), null);
  assert.equal(parseSseSnapshot(JSON.stringify({ code: "513100", date: 20261030, time: 162902, snap: ["纳指ETF", 2.239] }), "513100"), null);
  assert.equal(parseSseSnapshot(JSON.stringify({ code: "513100", date: 20261330, time: 162902, snap: ["纳指ETF", 2.239, null, 1.966, null, null, null, 1, 1] }), "513100"), null);
  assert.equal(parseSseSnapshot("not json at all", "513100"), null);
  assert.equal(parseSseSnapshot("{}", "513100"), null);
});

test("a non-positive Shanghai iopv becomes null but does not invent a value", () => {
  const quote = parseSseSnapshot(JSON.stringify({ code: "513100", date: 20261030, time: 162902, snap: ["纳指ETF", 2.239, null, 0, 2.241, 2.258, 2.234, 202945148, 456043207] }), "513100");
  assert.ok(quote);
  assert.equal(quote.iopv, null);
  assert.equal(quote.refNav, null);
  assert.equal(quote.refNavKind, null);
  assert.equal(quote.price, 2.239);
});

test("parses a Shenzhen ETF fixture and uses netValue as the reference NAV", () => {
  const quote = parseSzseQuote(fixture("szse-quote-159941-etf.json"), "159941", "ETF");
  assert.ok(quote);
  assert.equal(quote.name, "纳指ETF广发");
  assert.equal(quote.now, 1.649);
  assert.equal(quote.price, 1.649);
  assert.equal(quote.close, 1.69);
  assert.equal(quote.refNav, 1.471);
  assert.equal(quote.refNavKind, "reference-nav");
  assert.equal(quote.volume, 7393403);
  assert.equal(quote.amount, 1225154601.647);
  assert.equal(quote.priceDate, "2026-10-30");
  assert.equal(quote.priceAt, "2026-10-30T15:30:00+08:00");
});

test("parses a Shenzhen LOF fixture and uses prevNetValue as the reference NAV", () => {
  const quote = parseSzseQuote(fixture("szse-quote-161130-lof.json"), "161130", "LOF");
  assert.ok(quote);
  assert.equal(quote.refNav, 4.3963);
  assert.equal(quote.refNavKind, "previous-nav");
  assert.equal(quote.now, 4.631);
});

test("a Shenzhen quote for a different fund code or with no price is rejected", () => {
  assert.equal(parseSzseQuote(fixture("szse-quote-159941-etf.json"), "161130", "ETF"), null);
  assert.equal(parseSzseQuote(JSON.stringify({ datetime: "2026-10-30 15:30", data: { code: "159941", name: "纳指ETF广发", now: "0", netValue: "1.471" } }), "159941"), null);
  assert.equal(parseSzseQuote(JSON.stringify({ datetime: "2026-10-30 15:30", data: { code: "159941", name: "纳指ETF广发", now: "--", netValue: "1.471" } }), "159941"), null);
  assert.equal(parseSzseQuote(JSON.stringify({ datetime: "2026-10-30 15:30", data: { name: "纳指ETF广发", now: "1.649" } }), "159941"), null);
  assert.equal(parseSzseQuote("<html>blocked</html>", "159941"), null);
});

test("parses Eastmoney NAV history and keeps the latest valuation date", () => {
  const nav = parseEastmoneyNav(fixture("eastmoney-nav-513100.json"), "513100");
  assert.ok(nav);
  assert.equal(nav.nav, 1.9663);
  assert.equal(nav.navDate, "2026-10-29");
  assert.equal(nav.applyStatus, "暂停申购");
  assert.equal(nav.redemptionStatus, "场内卖出");
});

test("Eastmoney NAV failures return null instead of a guessed NAV", () => {
  assert.equal(parseEastmoneyNav(JSON.stringify({ Data: { LSJZList: [] }, ErrCode: 0 }), "513100"), null);
  assert.equal(parseEastmoneyNav(JSON.stringify({ Data: { LSJZList: [{ FSRQ: "2026-10-29", DWJZ: "1.9663" }] }, ErrCode: -999 }), "513100"), null);
  assert.equal(parseEastmoneyNav(JSON.stringify({ Data: { LSJZList: [{ FSRQ: "2026-10-29", DWJZ: "0.0000" }] }, ErrCode: 0 }), "513100"), null);
  assert.equal(parseEastmoneyNav(JSON.stringify({ Data: { LSJZList: [{ FSRQ: "not-a-date", DWJZ: "1.9663" }] }, ErrCode: 0 }), "513100"), null);
  assert.equal(parseEastmoneyNav("blocked by anti-bot", "513100"), null);
  assert.equal(parseEastmoneyNav(JSON.stringify({ Data: { fundCode: "159941", LSJZList: [{ FSRQ: "2026-10-29", DWJZ: "1.9663" }] }, ErrCode: 0 }), "513100"), null);
});

test("parses the Eastmoney push2 fallback quote using f59 decimals", () => {
  const quote = parseEastmoneyQuote(fixture("eastmoney-push2-513100.json"), "513100");
  assert.ok(quote);
  assert.equal(quote.price, 2.239);
  assert.equal(quote.preclose, 2.289);
  assert.equal(quote.name, "纳指ETF");
  assert.equal(quote.priceDate, "2026-10-30");
  assert.equal(quote.priceAt, "2026-10-30T08:12:00.000Z");
  assert.equal(parseEastmoneyQuote(JSON.stringify({ data: { f43: 2239, f57: "513100", f58: "纳指ETF", f59: 2, f60: 2289 } }), "513100").price, 22.39);
  // Without f86 the parser still returns the price but leaves the trade date unknown.
  assert.equal(parseEastmoneyQuote(JSON.stringify({ data: { f43: 2239, f57: "513100", f59: 3 } }), "513100").priceDate, null);
});

test("Eastmoney fallback reports the daily volume so a zero-volume quote can be refused", () => {
  // 真实抓取：2026-12-22 10:26，159941 开市停牌，f43 == f60 == 1635（昨收），f47 = 0。
  const quote = parseEastmoneyQuote(fixture("eastmoney-push2-159941-zero-volume.json"), "159941");
  assert.ok(quote);
  assert.equal(quote.price, 1.635);
  assert.equal(quote.preclose, 1.635);
  assert.equal(quote.volume, 0);
  // 缺 f47 时体积未知，不影响价格解析（此时无法据此判断是否零成交）。
  assert.equal(parseEastmoneyQuote(fixture("eastmoney-push2-513100.json"), "513100").volume, null);
});

test("Eastmoney push2 failures return null", () => {
  assert.equal(parseEastmoneyQuote(JSON.stringify({ data: { f43: 2239, f57: "159941", f58: "x", f59: 3 } }), "513100"), null);
  assert.equal(parseEastmoneyQuote(JSON.stringify({ data: { f43: "-", f57: "513100", f58: "x", f59: 3 } }), "513100"), null);
  assert.equal(parseEastmoneyQuote(JSON.stringify({ data: { f43: 2239, f57: "513100" } }), "513100"), null);
  assert.equal(parseEastmoneyQuote(JSON.stringify({ data: { f43: 2239, f57: "513100", f59: 99 } }), "513100"), null);
  assert.equal(parseEastmoneyQuote(JSON.stringify({ data: null }), "513100"), null);
});

test("beijingDateOf converts an ISO timestamp into the Beijing calendar date", () => {
  assert.equal(beijingDateOf("2026-10-30T15:05:00+08:00"), "2026-10-30");
  assert.equal(beijingDateOf("2026-10-30T00:30:00+08:00"), "2026-10-30");
  assert.equal(beijingDateOf("2026-10-29T17:00:00Z"), "2026-10-30");
  assert.equal(beijingDateOf("not-a-time"), null);
});

test("SSE zero-last zero-volume snapshot is a no-trade fact, not a parse failure", () => {
  // 真实抓取：2026-12-22 10:24:56，513100 因二级市场高溢价在开市起被停牌至 10:30，
  // 交易所把 `last`/`volume` 报成 0，`prev_close` 2.216（= 12-21 收盘）与 IOPV 正常。
  const quote = parseSseSnapshot(fixture("sse-snap-513100-halt.json"), "513100");
  assert.ok(quote);
  assert.equal(quote.noTrade, true);
  // 绝不拿昨收冒充现价：价格保持 null，由上层降级并给出「今日无成交」结论。
  assert.equal(quote.price, null);
  assert.equal(quote.last, null);
  assert.equal(quote.preclose, 2.216);
  assert.equal(quote.refNav, 1.8636);
  assert.equal(quote.volume, 0);
  assert.equal(quote.priceDate, "2026-12-22");
  // last 为 0 却有成交量：数据自相矛盾，仍然 fail closed。
  assert.equal(parseSseSnapshot(JSON.stringify({ code: "513100", date: 20261221, time: 102100, snap: ["纳指ETF", 0, 2.145, 1.8581, 0, 0, 0, 500000, 120000] }), "513100"), null);
  // 昨收也缺失时无法确认「零成交」是停牌还是数据缺失，同样 fail closed。
  assert.equal(parseSseSnapshot(JSON.stringify({ code: "513100", date: 20261221, time: 102100, snap: ["纳指ETF", 0, 0, 1.8581, 0, 0, 0, 0, 0] }), "513100"), null);
  // 昨收为 null（旧 `preclose` 字段名的后果）时零成交也无法确认，保持 fail closed。
  assert.equal(parseSseSnapshot(JSON.stringify({ code: "513100", date: 20261221, time: 102100, snap: ["纳指ETF", 0, null, 1.8581, 0, 0, 0, 0, 0] }), "513100"), null);
});

test("SZSE zero turnover snapshot is a no-trade fact, not a parse failure", () => {
  // 真实抓取：2026-12-22 10:24:50，159941 同样开市停牌：`now`/`volume` 为 null、
  // `amount` 为 0，`close` 1.635（昨收）与 `netValue` 1.392 照常给。
  const quote = parseSzseQuote(fixture("szse-quote-159941-halt.json"), "159941", "ETF");
  assert.ok(quote);
  assert.equal(quote.noTrade, true);
  assert.equal(quote.price, null);
  assert.equal(quote.now, null);
  assert.equal(quote.close, 1.635);
  assert.equal(quote.refNav, 1.392);
  assert.equal(quote.amount, 0);
  assert.equal(quote.priceDate, "2026-12-22");
  // 正常成交的 fixture 不能被标成无成交。
  assert.equal(parseSzseQuote(fixture("szse-quote-159941-etf.json"), "159941", "ETF").noTrade, false);
  // `now` 缺失但有成交金额：不是零成交，仍然 fail closed。
  assert.equal(parseSzseQuote(JSON.stringify({ datetime: "2026-12-22 10:24", data: { code: "159941", name: "纳指ETF广发", close: "1.635", now: null, volume: 100, amount: 163.5, netValue: "1.392", marketTime: "2026-12-22 10:24:50" } }), "159941", "ETF"), null);
  // 昨收也缺失时无法确认零成交，同样 fail closed。
  assert.equal(parseSzseQuote(JSON.stringify({ datetime: "2026-12-22 10:24", data: { code: "159941", name: "纳指ETF广发", close: null, now: null, volume: null, amount: 0, netValue: "1.392", marketTime: "2026-12-22 10:24:50" } }), "159941", "ETF"), null);
});
