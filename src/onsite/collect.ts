"use strict";

/**
 * On-exchange quote collection: official exchange quote → Eastmoney public quote
 * fallback, with Eastmoney NAV history for the valuation date and cross-check.
 *
 * One fund's failure is isolated: it becomes a D-grade quote with null premium and a
 * warning, never an exception that would abort the whole run. `closeByDate` keeps the
 * last five trading-day closes per code so the calibrated (same-valuation-day) premium
 * can be computed once the NAV for that day is published.
 */

import type { CollectorContext, ExchangeHealth, OnsiteFund, OnsiteSettings, PremiumSummary, QuoteObservation, RefNavKind } from "../types";

const parse = require("./parse");
const { evaluatePremium, summarizeQuotes } = require("./premium");

const SSE_SELECT = "name,last,prev_close,iopv,open,high,low,volume,amount";
const CLOSE_HISTORY_DAYS = 5;
const SSE_HOSTS = ["sse.com.cn"];
const SZSE_HOSTS = ["szse.cn"];
const EASTMONEY_HOSTS = ["eastmoney.com"];
/** The NAV endpoint silently returns ErrCode -999 without this Referer. */
const NAV_HEADERS = { Referer: "https://fundf10.eastmoney.com/" };

const { beijingDateOf, parseEastmoneyNav, parseEastmoneyQuote, parseSseSnapshot, parseSzseQuote } = parse;

interface ParsedQuote {
  name: string | null;
  price: number | null;
  priceDate: string;
  priceAt: string | null;
  refNav: number | null;
  refNavKind: RefNavKind | null;
  volume: number | null;
  amount: number | null;
  /** 官方快照明确表示今日零成交（`last`=0 且 `volume`=0，昨收可用）。 */
  noTrade?: boolean;
}

interface OnsiteCollection {
  quotes: QuoteObservation[];
  closeByDate: Record<string, Record<string, number>>;
  summary: PremiumSummary;
  health: ExchangeHealth;
}

function decodeText(resource: { bytes: Buffer | Uint8Array }): string {
  return new TextDecoder("utf-8").decode(resource.bytes);
}

/** 北京时间 `HH:MM`，用于判断 A 股是否已经开盘。 */
function beijingClock(iso: string): string | null {
  const timestamp = Date.parse(String(iso || ""));
  if (!Number.isFinite(timestamp)) return null;
  const shifted = new Date(timestamp + 8 * 60 * 60 * 1000);
  return `${String(shifted.getUTCHours()).padStart(2, "0")}:${String(shifted.getUTCMinutes()).padStart(2, "0")}`;
}

function emptyHealth(): ExchangeHealth {
  return { officialOk: 0, fallback: 0, failed: 0, degradedCodes: [] };
}

/**
 * SSE `snap` positions are positional, so the request must always use the canonical
 * `select`. We rebuild it from the configured URL instead of trusting a hand-edited
 * query string; SZSE returns a fixed object shape and its URL is used as configured.
 */
function officialQuoteUrl(fund: OnsiteFund): string {
  if (fund.exchange === "SSE") {
    const base = (fund.officialQuoteUrl || `http://yunhq.sse.com.cn:32041/v1/sh1/snap/${fund.code}`).split("?")[0];
    return `${base}?select=${SSE_SELECT}`;
  }
  return fund.officialQuoteUrl || `https://www.szse.cn/api/market/ssjjhq/getTimeData?marketId=1&code=${fund.code}`;
}

function eastmoneyQuoteUrl(fund: OnsiteFund, code: string): string {
  const market = fund.exchange === "SSE" ? "1" : "0";
  return `https://push2.eastmoney.com/api/qt/stock/get?secid=${market}.${code}&fields=f43,f47,f57,f58,f59,f60,f86`;
}

function eastmoneyNavUrl(code: string): string {
  return `https://api.fund.eastmoney.com/f10/lsjz?fundCode=${code}&pageIndex=1&pageSize=2`;
}

async function mapLimit<T, R>(items: T[], concurrency: number, iterator: (item: T, index: number) => Promise<R> | R): Promise<R[]> {
  const result = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), items.length || 1) }, async () => {
    while (next < items.length) {
      const index = next++;
      result[index] = await iterator(items[index], index);
    }
  });
  await Promise.all(workers);
  return result;
}

/**
 * The Eastmoney push2 endpoint intermittently answers HTTP 502 to CI runners (observed
 * while the SZSE official endpoint was already unreachable, which would leave 11 listings
 * with only carried-forward values). One short retry makes the fallback usable without
 * retrying the slow official requests.
 */
async function fetchQuoteWithOneRetry(context: CollectorContext, url: string, options: Record<string, unknown>) {
  try {
    return await context.fetchResource(url, options as never);
  } catch (firstError) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    try {
      return await context.fetchResource(url, options as never);
    } catch {
      throw firstError;
    }
  }
}

function degradedQuote(fund: OnsiteFund, observedAt: string, reason: string): QuoteObservation {
  return {
    code: fund.code,
    name: fund.name || fund.code,
    manager: fund.manager || "",
    index: fund.index || "",
    exchange: fund.exchange,
    vehicle: fund.vehicle,
    currency: fund.currency || "CNY",
    price: null,
    priceAt: null,
    priceDate: null,
    priceSource: null,
    refNav: null,
    refNavKind: null,
    refNavDate: null,
    nav: null,
    navDate: null,
    premiumLivePct: null,
    premiumLiveBasis: null,
    premiumCalibratedPct: null,
    calibratedForDate: null,
    turnoverCny: null,
    applyStatus: null,
    linksOtcCode: fund.linkFundCode || null,
    reliability: { grade: "D", reason },
    sources: [],
    observedAt,
    notes: [reason],
    carriedForward: false
  };
}

interface FundCollection {
  quote: QuoteObservation;
  priceSource: "official" | "eastmoney" | null;
}

async function collectOne(fund: OnsiteFund, settings: OnsiteSettings, context: CollectorContext, closeByDate: Record<string, Record<string, number>>): Promise<FundCollection> {
  const warnings = context.warnings;
  const sources: { url: string; kind: string; adapter: string }[] = [];
  let priceSource: "official" | "eastmoney" | null = null;
  let price: number | null = null;
  let priceAt: string | null = null;
  let priceDate: string | null = null;
  let volume: number | null = null;
  let turnoverCny: number | null = null;
  let officialRefNav: number | null = null;
  let officialRefNavKind: RefNavKind | null = null;
  let noTrade = false;
  const today = beijingDateOf(context.observedAt);
  // 开盘前（09:07 / 09:30 前）所有标的本来就零成交，那是「还没开盘」，不是当天的行情结论。
  const sessionStarted = (beijingClock(context.observedAt) ?? "") >= "09:30";

  // 1. Official exchange quote (A-grade price).
  if (settings.sources?.exchangeOfficial !== false) {
    try {
      const url = officialQuoteUrl(fund);
      const resource = await context.fetchResource(url, {
        allowedHosts: fund.exchange === "SSE" ? SSE_HOSTS : SZSE_HOSTS,
        timeoutMs: context.timeoutMs
      });
      const parsed: ParsedQuote | null = fund.exchange === "SSE"
        ? parseSseSnapshot(decodeText(resource), fund.code)
        : parseSzseQuote(decodeText(resource), fund.code, fund.vehicle);
      if (!parsed) throw new Error("response was not safely parsed");
      // 开盘前的零成交快照只是「还没开盘」，非交易日的零成交快照（`date` 是上一交易日）
      // 也没有当天含义：都仍按原来的失败路径降级，不得记成「今天无成交」。
      if (parsed.noTrade === true && (parsed.priceDate !== today || !sessionStarted)) {
        throw new Error(`zero-volume snapshot dated ${parsed.priceDate} is not a today no-trade conclusion`);
      }
      // 「今日无成交」只在快照日期就是今天时成立。
      noTrade = parsed.noTrade === true;
      priceSource = "official";
      price = noTrade ? null : parsed.price;
      priceAt = parsed.priceAt ?? null;
      priceDate = parsed.priceDate;
      volume = parsed.volume ?? null;
      turnoverCny = noTrade ? null : parsed.amount ?? null;
      officialRefNav = parsed.refNav ?? null;
      officialRefNavKind = parsed.refNavKind ?? null;
      sources.push({ url: resource.finalUrl || url, kind: "exchange-quote", adapter: fund.exchange === "SSE" ? "sse" : "szse" });
    } catch (error) {
      warnings.push(`${fund.code} onsite official quote: ${error.message}`);
    }
  }

  // 2. Eastmoney public quote fallback (B-grade price; no reference NAV available).
  // 交易所自己已明确回答「今日无成交」时不再回退：第三方只会给一个停牌前的旧价格，
  // 用它算出来的实时溢价没有意义，还会把结论从「无成交」改写成「有价格」。
  if (price == null && !noTrade && settings.sources?.eastmoney !== false) {
    try {
      const url = eastmoneyQuoteUrl(fund, fund.code);
      const resource = await fetchQuoteWithOneRetry(context, url, { allowedHosts: EASTMONEY_HOSTS, timeoutMs: context.timeoutMs });
      const parsed = parseEastmoneyQuote(decodeText(resource), fund.code);
      if (!parsed) throw new Error("response was not safely parsed");
      // `f47`=0 说明今天还没有一笔成交，`f43` 还是昨收：把它当实时价会算出一个并不存在的
      // 「实时溢价」（2026-12-22 早盘 513100/159941 等跨境 ETF 开市停牌时就是这样）。
      if (parsed.volume === 0) throw new Error("third-party quote reports zero volume today; its price is the previous close, not a live price");
      priceSource = "eastmoney";
      price = parsed.price;
      priceDate = parsed.priceDate || beijingDateOf(context.observedAt);
      priceAt = parsed.priceAt || (priceDate ? context.observedAt : null);
      if (!parsed.priceDate) warnings.push(`${fund.code} onsite fallback quote: last-trade timestamp unavailable; using the observation time as the price date`);
      if (!priceDate) warnings.push(`${fund.code} onsite fallback quote: observation time is not a valid timestamp; price date unavailable`);
      sources.push({ url: resource.finalUrl || url, kind: "third-party-quote", adapter: "eastmoney" });
    } catch (error) {
      warnings.push(`${fund.code} onsite fallback quote: ${error.message}`);
    }
  }

  // 3. Eastmoney NAV history: valuation date, apply status and cross-check source.
  let nav: number | null = null;
  let navDate: string | null = null;
  let applyStatus: string | null = null;
  if (settings.sources?.eastmoney !== false) {
    try {
      const url = eastmoneyNavUrl(fund.code);
      const resource = await context.fetchResource(url, {
        allowedHosts: EASTMONEY_HOSTS,
        timeoutMs: context.timeoutMs,
        headers: NAV_HEADERS
      });
      const parsed = parseEastmoneyNav(decodeText(resource), fund.code);
      if (!parsed) throw new Error("response was not safely parsed");
      nav = parsed.nav;
      navDate = parsed.navDate;
      applyStatus = parsed.applyStatus ?? null;
      sources.push({ url: resource.finalUrl || url, kind: "nav", adapter: "eastmoney" });
    } catch (error) {
      warnings.push(`${fund.code} onsite NAV: ${error.message}`);
    }
  }

  const evaluation = evaluatePremium({
    code: fund.code,
    price,
    priceDate,
    priceSource,
    officialRefNav,
    officialRefNavKind,
    nav,
    navDate,
    volume,
    turnoverCny,
    noTrade,
    closeByDate,
    settings
  });
  const notes: string[] = [...evaluation.notes];
  if (priceSource === "eastmoney") notes.push("Price timestamp is the observation time, not an exchange tick; the source is a third-party public quote.");

  const quote: QuoteObservation = {
    code: fund.code,
    name: fund.name || fund.code,
    manager: fund.manager || "",
    index: fund.index || "",
    exchange: fund.exchange,
    vehicle: fund.vehicle,
    currency: fund.currency || "CNY",
    price,
    priceAt,
    priceDate,
    priceSource,
    refNav: evaluation.refNav,
    refNavKind: evaluation.refNavKind,
    refNavDate: evaluation.refNavDate,
    nav,
    navDate,
    premiumLivePct: evaluation.premiumLivePct,
    premiumLiveBasis: evaluation.premiumLiveBasis,
    premiumCalibratedPct: evaluation.premiumCalibratedPct,
    calibratedForDate: evaluation.calibratedForDate,
    turnoverCny,
    applyStatus,
    linksOtcCode: fund.linkFundCode || null,
    reliability: evaluation.reliability,
    sources,
    observedAt: context.observedAt,
    notes,
    carriedForward: false,
    ...(noTrade ? { noTrade: true } : {})
  };
  return { quote, priceSource };
}

/**
 * Merge the fresh closes into the persisted close history. Only entries from the most
 * recent CLOSE_HISTORY_DAYS dates are kept (string sort works for YYYY-MM-DD), which is
 * enough to calibrate premiums once the matching valuation-day NAV appears.
 *
 * Official exchange closes are requested first, but a third-party close is stored when the
 * exchange endpoint is unreachable (the SZSE API is blocked from some overseas runners).
 * The current quote already drops to grade B/C when its price came from the fallback, so
 * fallback closes carry the same caveat. Later runs overwrite earlier ones: the 15:05 /
 * 20:30 close snapshot must replace any intraday price an earlier run stored for the same
 * trading date.
 */
function mergeCloseByDate(existing: Record<string, Record<string, number>> = {}, quotes: QuoteObservation[] = []): Record<string, Record<string, number>> {
  const merged: Record<string, Record<string, number>> = {};
  for (const [date, byCode] of Object.entries(existing || {})) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !byCode || typeof byCode !== "object") continue;
    const clean: Record<string, number> = {};
    for (const [code, close] of Object.entries(byCode)) {
      if (/^\d{6}$/.test(code) && typeof close === "number" && Number.isFinite(close) && close > 0) clean[code] = close;
    }
    if (Object.keys(clean).length) merged[date] = clean;
  }
  for (const quote of quotes) {
    if (quote.price == null || !Number.isFinite(quote.price) || quote.price <= 0 || !quote.priceDate) continue;
    const bucket = merged[quote.priceDate] || (merged[quote.priceDate] = {});
    bucket[quote.code] = quote.price;
  }
  const dates = Object.keys(merged).sort().slice(-CLOSE_HISTORY_DAYS);
  return Object.fromEntries(dates.map((date) => [date, merged[date]]));
}

async function collectOnsiteQuotes(
  funds: OnsiteFund[],
  settings: OnsiteSettings = {},
  context: CollectorContext,
  closeByDate: Record<string, Record<string, number>> = {}
): Promise<OnsiteCollection> {
  const active = (funds || []).filter((fund) => fund && fund.enabled !== false);
  const concurrency = Math.max(1, Number(settings.concurrency) || 2);
  const results = await mapLimit(active, concurrency, async (fund): Promise<FundCollection> => {
    try {
      return await collectOne(fund, settings, context, closeByDate);
    } catch (error) {
      context.warnings.push(`${fund.code} onsite: ${error.message}`);
      return { quote: degradedQuote(fund, context.observedAt, `onsite collection failed: ${error.message}`), priceSource: null };
    }
  });
  const quotes = results.map((result) => result.quote);
  const noTrade = quotes.filter((quote) => quote.noTrade === true).length;
  const health: ExchangeHealth = {
    officialOk: results.filter((result) => result.priceSource === "official" && result.quote.noTrade !== true).length,
    fallback: results.filter((result) => result.priceSource === "eastmoney").length,
    failed: results.filter((result) => result.priceSource === null).length,
    degradedCodes: quotes.filter((quote) => quote.reliability.grade === "D").map((quote) => quote.code).sort()
  };
  // 零成交是「结论」而不是「失败」：单独计数，页面上才能把停牌和抓取失败分开说。
  if (noTrade) health.noTrade = noTrade;
  return {
    quotes,
    closeByDate: mergeCloseByDate(closeByDate, quotes),
    summary: summarizeQuotes(quotes, settings, context.observedAt),
    health
  };
}

module.exports = {
  CLOSE_HISTORY_DAYS,
  NAV_HEADERS,
  SSE_SELECT,
  collectOnsiteQuotes,
  emptyHealth,
  mergeCloseByDate,
  officialQuoteUrl
};
