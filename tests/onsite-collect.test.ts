"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { collectOnsiteQuotes } = require("../src/onsite/collect");
const { stableSnapshot } = require("../src/collector");
const config = require("../config/funds.example.json");

const OBSERVED_AT = "2026-10-30T15:05:00+08:00";
const NAV_DATE = "2026-10-29";

// Values verified against the 2026-10-30 close / 2026-10-29 NAV snapshot documented in
// docs/plan-onsite-premium.md §4.4. Used only to synthesize offline fixture responses.
const MEASURED = {
  "159501": { price: 2.158, refNav: 1.847 },
  "159513": { price: 1.781, refNav: 1.638 },
  "159632": { price: 2.434, refNav: 2.234 },
  "159659": { price: 2.356, refNav: 2.125 },
  "159660": { price: 2.358, refNav: 2.149 },
  "159696": { price: 2.072, refNav: 1.831 },
  "159941": { price: 1.649, refNav: 1.471 },
  "513100": { price: 2.239, refNav: 1.966 },
  "513110": { price: 2.455, refNav: 2.2574 },
  "513300": { price: 2.674, refNav: 2.4366 },
  "513390": { price: 2.42, refNav: 2.2067 },
  "513870": { price: 2.067, refNav: 1.8728 },
  "159612": { price: 2.047, refNav: 1.923 },
  "159655": { price: 1.984, refNav: 1.872 },
  "513500": { price: 2.657, refNav: 2.4516 },
  "513650": { price: 1.982, refNav: 1.8676 },
  "161125": { price: 3.256, refNav: 3.1403 },
  "161130": { price: 4.631, refNav: 4.3963 }
};

function fundsByCode() {
  return new Map(config.onsiteFunds.map((fund) => [fund.code, fund]));
}

function resource(body, url) {
  return { bytes: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)), contentType: "application/json", finalUrl: url };
}

function codeFrom(url, key) {
  if (key === "snap") {
    const match = String(url).match(/\/snap\/(\d{6})/);
    return match ? match[1] : "";
  }
  if (key === "code") return new URL(url).searchParams.get("code");
  const match = String(url).match(new RegExp(`[?&]${key}=([0-9]{6})`));
  return match ? match[1] : "";
}

function sseBody(code) {
  const fund = fundsByCode().get(code);
  const measured = MEASURED[code];
  return {
    code,
    date: 20261030,
    time: 150500,
    snap: [fund.name, measured.price, measured.price - 0.02, measured.refNav, measured.price, measured.price + 0.01, measured.price - 0.01, 202945148, 456043207]
  };
}

function szseBody(code) {
  const fund = fundsByCode().get(code);
  const measured = MEASURED[code];
  const isLof = fund.vehicle === "LOF";
  return {
    datetime: "2026-10-30 15:30",
    data: {
      code,
      name: fund.name,
      now: String(measured.price),
      close: String(measured.price - 0.02),
      netValue: isLof ? null : String(measured.refNav),
      prevNetValue: isLof ? String(measured.refNav) : null,
      amount: 1225154601.647,
      volume: 7393403,
      marketTime: "2026-10-30 15:30:00"
    }
  };
}

function navBody(code) {
  const measured = MEASURED[code];
  return {
    Data: { LSJZList: [{ FSRQ: NAV_DATE, DWJZ: String(measured.refNav), SGZT: "暂停申购", SHZT: "场内卖出" }] },
    ErrCode: 0,
    ErrTotalCount: 1
  };
}

function context(fetchResource, warnings = []) {
  return { observedAt: OBSERVED_AT, warnings, timeoutMs: 1000, fetchResource };
}

function successFetch(overrides = {}) {
  return async (url, options = {}) => {
    if (overrides.handler) {
      const handled = await overrides.handler(url, options);
      if (handled) return handled;
    }
    if (String(url).includes("yunhq.sse.com.cn")) return resource(sseBody(codeFrom(url, "snap")), url);
    if (String(url).includes("szse.cn/api/market")) return resource(szseBody(codeFrom(url, "code")), url);
    if (String(url).includes("f10/lsjz")) return resource(navBody(codeFrom(url, "fundCode")), url);
    throw new Error(`unexpected URL in stub: ${url}`);
  };
}

test("collects all 18 configured funds from the official quote source", async () => {
  const warnings = [];
  const result = await collectOnsiteQuotes(config.onsiteFunds, config.onsite, context(successFetch(), warnings), {});
  assert.equal(result.quotes.length, 18);
  assert.equal(warnings.length, 0);
  assert.deepEqual(result.health, { officialOk: 18, fallback: 0, failed: 0, degradedCodes: [] });
  assert.equal(result.summary.count, 18);
  assert.equal(result.summary.degraded, 0);
  assert.equal(result.summary.thresholds.p25, null);
  for (const quote of result.quotes) {
    // LOF listings have no IOPV; they use the published NAV and therefore grade B.
    assert.equal(quote.reliability.grade, quote.vehicle === "LOF" ? "B" : "A", quote.code);
    assert.equal(quote.priceSource, "official", quote.code);
    assert.ok(quote.price > 0, quote.code);
    assert.ok(quote.premiumLivePct > 0, quote.code);
    assert.equal(quote.priceDate, "2026-10-30");
    assert.equal(quote.navDate, NAV_DATE);
    assert.equal(quote.applyStatus, "暂停申购");
  }
  assert.equal(result.quotes.find((quote) => quote.code === "513100").premiumLivePct, 13.89);
  assert.equal(result.quotes.find((quote) => quote.code === "161130").refNavKind, "nav");
  assert.equal(result.quotes.find((quote) => quote.code === "161130").premiumLivePct, 5.34);
  assert.deepEqual(Object.keys(result.closeByDate), ["2026-10-30"]);
  assert.equal(Object.keys(result.closeByDate["2026-10-30"]).length, 18);
  assert.equal(result.closeByDate["2026-10-30"]["513100"], 2.239);
});

test("official quote requests use canonical SSE select and NAV requests send Referer", async () => {
  const seen = [];
  const fetchResource = successFetch({
    handler: (url, options) => {
      seen.push({ url: String(url), options });
      return null;
    }
  });
  await collectOnsiteQuotes(config.onsiteFunds, config.onsite, context(fetchResource), {});
  const sseRequest = seen.find((entry) => entry.url.includes("yunhq.sse.com.cn"));
  assert.match(sseRequest.url, /select=name,last,prev_close,iopv,open,high,low,volume,amount/);
  // `preclose` 不是上交所的字段名：写错会静默返回 null，昨收永远拿不到（2026-12-22 定位）。
  assert.equal(sseRequest.url.includes("preclose"), false);
  assert.deepEqual(sseRequest.options.allowedHosts, ["sse.com.cn"]);
  const navRequests = seen.filter((entry) => entry.url.includes("f10/lsjz"));
  assert.equal(navRequests.length, 18);
  for (const request of navRequests) assert.equal(request.options.headers.Referer, "https://fundf10.eastmoney.com/");
});

test("onsite collection honours its concurrency setting", async () => {
  let active = 0;
  let peak = 0;
  const fetchResource = async (url) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    if (String(url).includes("yunhq.sse.com.cn")) return resource(sseBody(codeFrom(url, "snap")), url);
    if (String(url).includes("szse.cn/api/market")) return resource(szseBody(codeFrom(url, "code")), url);
    if (String(url).includes("f10/lsjz")) return resource(navBody(codeFrom(url, "fundCode")), url);
    throw new Error("unexpected");
  };
  await collectOnsiteQuotes(config.onsiteFunds, config.onsite, context(fetchResource), {});
  assert.ok(peak <= 2, `peak concurrency was ${peak}`);
});

test("falls back to the Eastmoney public quote when the official quote fails", async () => {
  const fund = fundsByCode().get("513100");
  const warnings = [];
  const fetchResource = successFetch({
    handler: (url) => {
      if (String(url).includes("yunhq.sse.com.cn")) throw new Error("HTTP 502");
      if (String(url).includes("push2.eastmoney.com")) {
        return resource(fs.readFileSync(path.join(__dirname, "fixtures", "onsite", "eastmoney-push2-513100.json"), "utf8"), url);
      }
      if (String(url).includes("f10/lsjz")) {
        return resource(fs.readFileSync(path.join(__dirname, "fixtures", "onsite", "eastmoney-nav-513100.json"), "utf8"), url);
      }
      return null;
    }
  });
  const result = await collectOnsiteQuotes([fund], config.onsite, context(fetchResource, warnings), {});
  assert.equal(result.quotes.length, 1);
  const quote = result.quotes[0];
  assert.equal(quote.reliability.grade, "B");
  assert.equal(quote.priceSource, "eastmoney");
  assert.equal(quote.price, 2.239);
  assert.equal(quote.priceDate, "2026-10-30");
  assert.equal(quote.refNav, 1.9663);
  assert.equal(quote.refNavKind, "nav");
  assert.equal(quote.premiumLivePct, 13.87);
  // A fallback close is still the exchange close, so it is persisted for calibration;
  // its lower grade is already reflected on the quote (B).
  assert.deepEqual(result.closeByDate, { "2026-10-30": { "513100": 2.239 } });
  assert.deepEqual(result.health, { officialOk: 0, fallback: 1, failed: 0, degradedCodes: [] });
  assert.ok(warnings.some((warning) => /official quote/.test(warning)));
  assert.deepEqual(quote.sources.map((source) => source.kind), ["third-party-quote", "nav"]);
});

test("retries the Eastmoney fallback once after a transient HTTP 502", async () => {
  const fund = fundsByCode().get("513100");
  const warnings = [];
  let push2Calls = 0;
  const fetchResource = successFetch({
    handler: (url) => {
      if (String(url).includes("yunhq.sse.com.cn")) throw new Error("ETIMEDOUT");
      if (String(url).includes("push2.eastmoney.com")) {
        push2Calls += 1;
        if (push2Calls === 1) throw new Error("HTTP 502");
        return resource(fs.readFileSync(path.join(__dirname, "fixtures", "onsite", "eastmoney-push2-513100.json"), "utf8"), url);
      }
      if (String(url).includes("f10/lsjz")) return resource(fs.readFileSync(path.join(__dirname, "fixtures", "onsite", "eastmoney-nav-513100.json"), "utf8"), url);
      return null;
    }
  });
  const result = await collectOnsiteQuotes([fund], config.onsite, context(fetchResource, warnings), {});
  assert.equal(push2Calls, 2);
  assert.equal(result.quotes[0].priceSource, "eastmoney");
  assert.equal(result.quotes[0].reliability.grade, "B");
  assert.equal(result.quotes[0].priceDate, "2026-10-30");
  assert.deepEqual(result.health, { officialOk: 0, fallback: 1, failed: 0, degradedCodes: [] });
});

test("a later fallback close replaces an earlier stored close but stays grade B", async () => {
  const fund = fundsByCode().get("513100");
  const fetchResource = successFetch({
    handler: (url) => {
      if (String(url).includes("yunhq.sse.com.cn")) throw new Error("HTTP 502");
      if (String(url).includes("push2.eastmoney.com")) return resource(fs.readFileSync(path.join(__dirname, "fixtures", "onsite", "eastmoney-push2-513100.json"), "utf8"), url);
      if (String(url).includes("f10/lsjz")) return resource(fs.readFileSync(path.join(__dirname, "fixtures", "onsite", "eastmoney-nav-513100.json"), "utf8"), url);
      return null;
    }
  });
  const existing = { "2026-10-30": { "513100": 2.0 }, "2026-10-29": { "513100": 1.98 } };
  const result = await collectOnsiteQuotes([fund], config.onsite, context(fetchResource), existing);
  assert.equal(result.quotes[0].priceSource, "eastmoney");
  assert.equal(result.quotes[0].reliability.grade, "B");
  // The 15:05/20:30 close must overwrite an earlier (possibly intraday) value for the same date.
  assert.deepEqual(result.closeByDate, { "2026-10-29": { "513100": 1.98 }, "2026-10-30": { "513100": 2.239 } });
});

test("isolates a total failure as one D-grade quote instead of throwing", async () => {
  const fund = fundsByCode().get("513100");
  const warnings = [];
  const fetchResource = async (url) => {
    throw new Error(`upstream unavailable: ${url}`);
  };
  const result = await collectOnsiteQuotes([fund], config.onsite, context(fetchResource, warnings), {});
  const quote = result.quotes[0];
  assert.equal(quote.reliability.grade, "D");
  assert.equal(quote.price, null);
  assert.equal(quote.premiumLivePct, null);
  assert.equal(quote.premiumCalibratedPct, null);
  assert.ok(quote.notes.length > 0);
  assert.deepEqual(result.health, { officialOk: 0, fallback: 0, failed: 1, degradedCodes: ["513100"] });
  assert.equal(result.summary.degraded, 1);
  assert.ok(warnings.length >= 3);
});

test("keeps a B-grade indicative premium when only the published NAV fails", async () => {
  const fund = fundsByCode().get("513100");
  const fetchResource = successFetch({
    handler: (url) => {
      if (String(url).includes("f10/lsjz")) throw new Error("HTTP 403");
      return null;
    }
  });
  const result = await collectOnsiteQuotes([fund], config.onsite, context(fetchResource), {});
  const quote = result.quotes[0];
  assert.equal(quote.reliability.grade, "B");
  assert.equal(quote.reliability.reason, "official exchange reference NAV available; the published NAV cross-check is unavailable");
  assert.equal(quote.priceSource, "official");
  assert.equal(quote.price, 2.239);
  assert.equal(quote.refNav, 1.966);
  assert.equal(quote.refNavKind, "iopv");
  assert.equal(quote.refNavDate, null);
  assert.equal(quote.premiumLivePct, 13.89);
  assert.equal(quote.premiumCalibratedPct, null);
  assert.ok(quote.notes.some((note) => /cross-checked/.test(note)));
  assert.deepEqual(result.health, { officialOk: 1, fallback: 0, failed: 0, degradedCodes: [] });
  assert.equal(result.summary.degraded, 0);
  assert.deepEqual(result.closeByDate, { "2026-10-30": { "513100": 2.239 } });
});

test("merges closes into closeByDate and only keeps the most recent five dates", async () => {
  const fund = fundsByCode().get("513100");
  const existing = {
    "2026-10-23": { "513100": 2.0 },
    "2026-10-24": { "513100": 2.01 },
    "2026-10-25": { "513100": 2.02 },
    "2026-10-26": { "513100": 2.03 },
    "2026-10-27": { "513100": 2.04 },
    "2026-10-28": { "513100": 2.05 },
    "2026-10-29": { "513100": 2.1 },
    "2026-10-30": { "513100": 1.5 }
  };
  const result = await collectOnsiteQuotes([fund], config.onsite, context(successFetch()), existing);
  assert.deepEqual(Object.keys(result.closeByDate), ["2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29", "2026-10-30"]);
  assert.equal(result.closeByDate["2026-10-30"]["513100"], 2.239);
  assert.equal(result.closeByDate["2026-10-29"]["513100"], 2.1);
});

test("skips funds disabled in the onsite configuration", async () => {
  const fund = { ...fundsByCode().get("513100"), enabled: false };
  const result = await collectOnsiteQuotes([fund], config.onsite, context(successFetch()), {});
  assert.deepEqual(result.quotes, []);
  assert.deepEqual(result.health, { officialOk: 0, fallback: 0, failed: 0, degradedCodes: [] });
  assert.deepEqual(result.closeByDate, {});
});

test("official zero-volume snapshot becomes a no-trade conclusion, not a fetch failure", async () => {
  const warnings = [];
  const calls = [];
  const fetchResource = successFetch({
    handler: (url) => {
      calls.push(String(url));
      if (String(url).includes("/snap/513100")) {
        // 与 SSE 真实形状一致：停牌期间 last=0、volume=0，昨收与 IOPV 正常。
        return resource(JSON.stringify({
          code: "513100", date: 20261030, time: 100500,
          snap: ["纳指ETF", 0, 2.1, 1.9, 0, 0, 0, 0, 0]
        }), url);
      }
      return null;
    }
  });
  const result = await collectOnsiteQuotes(config.onsiteFunds, config.onsite, context(fetchResource, warnings), {});
  const quote = result.quotes.find((item) => item.code === "513100");
  assert.equal(quote.noTrade, true);
  assert.equal(quote.price, null);
  assert.equal(quote.priceDate, OBSERVED_AT.slice(0, 10));
  assert.equal(quote.premiumLivePct, null);
  assert.equal(quote.premiumCalibratedPct, null);
  assert.equal(quote.reliability.grade, "D");
  assert.match(quote.reliability.reason, /no trading today/);
  // 交易所已明确回答「今日无成交」时不能再去拿第三方的停牌前旧价格。
  assert.equal(calls.some((url) => url.includes("push2") && url.includes("513100")), false);
  assert.equal(result.health.noTrade, 1);
  assert.equal(result.health.officialOk, 17);
  assert.equal(result.health.failed, 0);
  assert.deepEqual(result.health.degradedCodes, ["513100"]);
  // 零成交当天没有可用的收盘价，不得写进收盘历史给校准溢价用。
  assert.equal(result.closeByDate["2026-10-30"]["513100"], undefined);
});

test("a no-trade quote is never replaced by the previous session's carried price", () => {
  const priorPrice = {
    code: "513100", name: "纳指ETF", manager: "国泰基金", index: "nasdaq100", exchange: "SSE", vehicle: "ETF",
    currency: "CNY", price: 2.239, priceAt: "2026-10-29T15:00:00+08:00", priceDate: "2026-10-29",
    priceSource: "official", refNav: 1.966, refNavKind: "iopv", refNavDate: "2026-10-29", nav: 1.9663,
    navDate: "2026-10-29", premiumLivePct: 13.89, premiumLiveBasis: "iopv", premiumCalibratedPct: 13.89,
    calibratedForDate: "2026-10-29", turnoverCny: 456043207, applyStatus: "暂停申购", linksOtcCode: null,
    reliability: { grade: "A", reason: "current exchange quote matched" }, sources: [],
    observedAt: "2026-10-29T15:05:00+08:00", notes: [], carriedForward: false
  };
  const before = { observedAt: priorPrice.observedAt, rows: [], byKey: {}, fees: [], holdings: [], quotes: [priorPrice], quotesByCode: { "513100": priorPrice }, closeByDate: {} };
  const noTradeQuote = {
    ...priorPrice, price: null, priceDate: "2026-10-30", priceAt: "2026-10-30T10:05:00+08:00",
    premiumLivePct: null, premiumLiveBasis: null, premiumCalibratedPct: null, calibratedForDate: null,
    turnoverCny: null, observedAt: "2026-10-30T10:05:00+08:00", noTrade: true, carriedForward: false,
    reliability: { grade: "D", reason: "no trading today (possible suspension); the live premium is withheld" },
    notes: ["今日在交易所没有任何成交"]
  };
  const snapshot = stableSnapshot("2026-10-30T10:05:00+08:00", [], before, [], [], [noTradeQuote], {});
  const kept = snapshot.quotesByCode["513100"];
  assert.equal(kept.noTrade, true);
  assert.equal(kept.price, null);
  assert.equal(kept.carriedForward, false);
  assert.equal(kept.reliability.grade, "D");
});

test("a pre-open zero-volume snapshot is not reported as a no-trade conclusion", async () => {
  const warnings = [];
  const fetchResource = successFetch({
    handler: (url) => {
      if (String(url).includes("/snap/513100")) {
        return resource(JSON.stringify({ code: "513100", date: 20261030, time: 90500, snap: ["纳指ETF", 0, 2.1, 1.9, 0, 0, 0, 0, 0] }), url);
      }
      return null;
    }
  });
  // 09:05 还没开盘，零成交是常态：必须走原来的失败路径，而不是给「今日无成交」标签。
  const result = await collectOnsiteQuotes(config.onsiteFunds, config.onsite, {
    observedAt: "2026-10-30T09:05:00+08:00", warnings, timeoutMs: 1000, fetchResource
  }, {});
  const quote = result.quotes.find((item) => item.code === "513100");
  assert.equal(quote.noTrade, undefined);
  assert.equal(quote.price, null);
  assert.equal(result.health.noTrade, undefined);
  assert.ok(warnings.some((warning) => warning.includes("not a today no-trade conclusion")));
});

test("a Shenzhen zero-turnover snapshot becomes the same no-trade conclusion", async () => {
  const fund = fundsByCode().get("159941");
  const warnings = [];
  const calls = [];
  const fetchResource = successFetch({
    handler: (url) => {
      calls.push(String(url));
      if (String(url).includes("szse.cn/api/market")) {
        return resource(fs.readFileSync(path.join(__dirname, "fixtures", "onsite", "szse-quote-159941-halt.json"), "utf8"), url);
      }
      if (String(url).includes("f10/lsjz")) return resource(navBody("159941"), url);
      return null;
    }
  });
  // 深市停牌在 10:24 仍在持续：now=null / volume=null / amount=0，close 与 netValue 正常。
  const result = await collectOnsiteQuotes([fund], config.onsite, {
    observedAt: "2026-12-22T10:25:00+08:00", warnings, timeoutMs: 1000, fetchResource
  }, {});
  const quote = result.quotes[0];
  assert.equal(quote.noTrade, true);
  assert.equal(quote.price, null);
  assert.equal(quote.priceDate, "2026-12-22");
  assert.equal(quote.premiumLivePct, null);
  assert.equal(quote.reliability.grade, "D");
  assert.match(quote.reliability.reason, /no trading today/);
  // 交易所已明确回答「今日无成交」时不能再去拿第三方的停牌前旧价格。
  assert.equal(calls.some((url) => url.includes("push2")), false);
  assert.equal(result.health.noTrade, 1);
  assert.equal(result.health.failed, 0);
  assert.deepEqual(result.health.degradedCodes, ["159941"]);
  assert.equal(result.closeByDate["2026-12-22"], undefined);
});

test("a zero-volume Eastmoney fallback is refused instead of faking a live premium", async () => {
  const fund = fundsByCode().get("159941");
  const warnings = [];
  const fetchResource = successFetch({
    handler: (url) => {
      if (String(url).includes("szse.cn/api/market")) throw new Error("HTTP 502");
      if (String(url).includes("push2.eastmoney.com")) {
        return resource(fs.readFileSync(path.join(__dirname, "fixtures", "onsite", "eastmoney-push2-159941-zero-volume.json"), "utf8"), url);
      }
      if (String(url).includes("f10/lsjz")) return resource(navBody("159941"), url);
      return null;
    }
  });
  const result = await collectOnsiteQuotes([fund], config.onsite, {
    observedAt: "2026-12-22T10:25:00+08:00", warnings, timeoutMs: 1000, fetchResource
  }, {});
  const quote = result.quotes[0];
  // 官方失败 + 第三方零成交 = 没有实时价：保持失败关闭，不打「有价格」的实时溢价。
  assert.equal(quote.price, null);
  assert.equal(quote.priceSource, null);
  assert.equal(quote.premiumLivePct, null);
  assert.equal(quote.reliability.grade, "D");
  assert.equal(result.health.failed, 1);
  assert.ok(warnings.some((warning) => warning.includes("zero volume today")));
});
