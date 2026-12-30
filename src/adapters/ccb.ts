"use strict";
const { createAdapter } = require("./base");
const { normalizeExtractedText, resourceToHtml, resourceToText } = require("../parser");
const { readEventCache, updateNoticeTimeline } = require("../notice-events");

// 建信每年另发一份「YYYY年因境外主要交易市场休市暂停申购、赎回等业务的公告」，只列当年境外休市日，
// 不改额度。它不能进额度事件时间线（进不去就会把「最新公告未解析」判成 stale 并降成 unknown/D），
// 单独解析出日期名单，用来在名单当天标出「临时暂停」。
const HOLIDAY_SCHEDULE_TITLE = /(\d{4})年因境外主要(?:交易)?市场(?:休市|节假日|非交易日)[^。]{0,30}暂停申购/;

function isHolidayScheduleNotice(notice) {
  return HOLIDAY_SCHEDULE_TITLE.test(String(notice?.title || ""));
}

function holidayYearFromTitle(title) {
  return String(title || "").match(HOLIDAY_SCHEDULE_TITLE)?.[1] || null;
}

// 正文按「1月18日」列日期且不带年份（年份写在公告标题上），落款「2026年12月30日」带年份。
// 后顾断言同时排除「年」和数字：否则会在「12月30日」里从第二位起误匹配成「2月30日」。
function holidayDatesFromText(text, year) {
  const dates = new Set();
  if (!/^\d{4}$/.test(String(year || ""))) return dates;
  const compact = String(text || "").replace(/\s+/g, "");
  const pattern = /(?<![年\d])(\d{1,2})月(\d{1,2})日/g;
  let match;
  while ((match = pattern.exec(compact)) !== null) {
    const month = Number(match[1]);
    const day = Number(match[2]);
    if (month < 1 || month > 12 || day < 1 || day > 31) continue;
    dates.add(`${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`);
  }
  return dates;
}

function shanghaiDate(observedAt) {
  const stamp = Date.parse(observedAt || new Date().toISOString());
  const resolved = Number.isNaN(stamp) ? new Date() : new Date(stamp);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" })
    .format(resolved);
}

function decodeNoticeList(resource) {
  const payload = JSON.parse(new TextDecoder().decode(resource.bytes));
  const notices = payload?.data?.content;
  if (!Array.isArray(notices)) throw new Error("official notice list shape changed");
  return notices.filter((notice) => Number.isInteger(notice?.cntId) && /^20\d{2}-\d{2}-\d{2}$/.test(notice?.date || "") &&
    /建信纳斯达克100指数型证券投资基金（QDII）/.test(notice?.title || "") && /(暂停|恢复|申购|限额)/.test(notice.title));
}

// 建信常按份额单独发限额公告（如"T类基金份额暂停大额申购"），标题点名了份额类别时只对该类生效。
function shareClassesFromTitle(title) {
  const classes = [...String(title || "").matchAll(/([A-Z])类(?:基金)?份额/g)].map((match) => match[1]);
  return [...new Set(classes)];
}

function appliesToShareClass(candidate, fund) {
  return !candidate.shareClasses.length || candidate.shareClasses.includes(fund.shareClass || "");
}

function latestLimitNotice(resource) {
  return decodeNoticeList(resource).sort((a, b) => b.date.localeCompare(a.date))[0] || null;
}

function discoverNoticeCandidates(resource) {
  return decodeNoticeList(resource).filter((notice) => !isHolidayScheduleNotice(notice)).map((notice) => ({
    manager: "建信基金",
    title: notice.title,
    url: `https://www.ccbfund.cn/resource/static/content/${notice.cntId}.html`,
    publishedAt: notice.date,
    fundCodes: [],
    currencyScope: "all",
    shareClasses: shareClassesFromTitle(notice.title),
    eventHint: /恢复申购/.test(notice.title) ? "resume" : "unknown",
    cacheKey: `https://www.ccbfund.cn/resource/static/content/${notice.cntId}.html#attachment-v2`
  })).slice(0, 12);
}

function extractDocumentUrl(html, baseUrl) {
  const match = String(html || "").match(/<a\b[^>]*href=["']([^"']+\.(?:docx?|pdf)(?:\?[^"']*)?)["']/i);
  return match ? new URL(match[1], baseUrl).toString() : null;
}

function parseDirectAmount(text, fund) {
  const value = normalizeExtractedText(text);
  const directClause = value.match(/针对在建信基金直销渠道[^。；]{0,500}/)?.[0];
  if (directClause && directClause.includes(String(fund.code))) {
    const directAmount = directClause.match(/高于\s*([\d,]+(?:\.\d+)?)\s*(元|美元)/);
    if (directAmount) {
      const amount = Number(directAmount[1].replace(/,/g, ""));
      if (Number.isFinite(amount) && amount > 0) return { amount, currency: directAmount[2] === "美元" ? "USD" : "CNY" };
    }
  }
  const codesMatch = value.match(/下属分级基金的交易代码\s+((?:\d{6}\s+){1,7}\d{6})/);
  if (!codesMatch) return null;
  const codes = codesMatch[1].match(/\d{6}/g) || [];
  const index = codes.indexOf(String(fund.code));
  if (index < 0) return null;
  const tail = value.slice(codesMatch.index + codesMatch[0].length);
  // 全渠道公告的限额表混排美元/人民币份额，表头不再带“（单位：…）”，只能逐格读单位；
  // 直销渠道公告仍带单位表头，且未覆盖的份额类别记“-”，仍按 null 处理。
  const row = tail.match(/下属分级基金的限制申购金额(（单位：(人民币元|美元)）)?\s*/);
  if (!row) return null;
  const segment = tail.slice(row.index + row[0].length).split(/下属分级基金的限制定期|其他需要提示/)[0];
  const cells = segment.match(/[-—]|[\d,]+(?:\.\d+)?\s*(?:美元|元)?/g) || [];
  const raw = cells[index];
  if (!raw || /^[-—]$/.test(raw)) return null;
  const amount = Number(raw.replace(/[^\d.]/g, ""));
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const currency = /美元$/.test(raw) ? "USD" : /元$/.test(raw) ? "CNY" : (row[2] === "美元" ? "USD" : (fund.currency || "CNY"));
  return { amount, currency };
}

function discoverHolidaySchedules(resource) {
  return decodeNoticeList(resource).filter(isHolidayScheduleNotice).map((notice) => ({
    manager: "建信基金",
    title: notice.title,
    url: `https://www.ccbfund.cn/resource/static/content/${notice.cntId}.html`,
    publishedAt: notice.date,
    fundCodes: [],
    currencyScope: "all",
    shareClasses: [],
    eventHint: "unknown",
    cacheKey: `https://www.ccbfund.cn/resource/static/content/${notice.cntId}.html#attachment-v2`
  }));
}

async function loadHolidayDates(adapter, candidate, fund, context) {
  try {
    const article = await context.fetchResource(candidate.url, { allowedHosts: adapter.allowedHosts, timeoutMs: context.timeoutMs });
    const documentUrl = extractDocumentUrl(resourceToHtml(article), article.finalUrl);
    if (!documentUrl) throw new Error("official holiday schedule has no supported attachment");
    const document = await context.fetchResource(documentUrl, { allowedHosts: adapter.allowedHosts, timeoutMs: context.timeoutMs });
    const dates = holidayDatesFromText(await resourceToText(document), holidayYearFromTitle(candidate.title));
    return dates.size ? dates : null;
  } catch (error) {
    context.warnings.push(`${fund.code} ccb holiday schedule: ${error.message}`);
    return null;
  }
}

const NOTICE_PAGE_LIMIT = 3;

function listUrlForPage(url, page) {
  if (page === 1) return url;
  return /([?&])page=\d+/.test(url)
    ? url.replace(/([?&])page=\d+/, `$1page=${page}`)
    : `${url}${url.includes("?") ? "&" : "?"}page=${page}`;
}

// 建信把同一只基金的限额公告挂在不同基金代码下，最新一页可能只有其它份额类别的公告，
// 因此按日期倒序翻页，直到出现适用于当前份额类别的公告为止。
// 页面上出现的年度休市公告单独收集：它不参与「是否已覆盖本份额类别」的翻页判据，也不能当成额度公告。
async function loadNoticeCandidates(adapter, fund, context) {
  const base = adapter.defaultSource(fund);
  const seen = new Map();
  const schedules = new Map();
  for (let page = 1; page <= NOTICE_PAGE_LIMIT; page += 1) {
    let list;
    try {
      list = await context.fetchResource(listUrlForPage(base, page), { allowedHosts: adapter.allowedHosts, timeoutMs: context.timeoutMs });
    } catch (error) {
      if (page === 1) throw error;
      context.warnings.push(`${fund.code} ccb notice page ${page}: ${error.message}`);
      break;
    }
    for (const candidate of discoverNoticeCandidates(list)) if (!seen.has(candidate.cacheKey)) seen.set(candidate.cacheKey, candidate);
    for (const schedule of discoverHolidaySchedules(list)) if (!schedules.has(schedule.cacheKey)) schedules.set(schedule.cacheKey, schedule);
    if ([...seen.values()].some((candidate) => appliesToShareClass(candidate, fund))) break;
  }
  return { candidates: [...seen.values()], schedules: [...schedules.values()] };
}

const adapter = createAdapter({ id: "ccb", manager: "建信基金", allowedHosts: ["ccbfund.cn"], parseAmount: parseDirectAmount,
  focus: (text) => text,
  defaultSource: (fund) => `https://www.ccbfund.cn/website/v1/api/fund/notice?fundCode=${fund.code}&categoryId=&keyword=&start=&end=&page=1`,
  detailSource: (fund) => `https://www.ccbfund.cn/#/fund?fundCode=${fund.code}` });

adapter.collect = async function collect(fund, context) {
  const listUrl = this.defaultSource(fund);
  try {
    const { candidates, schedules } = await loadNoticeCandidates(this, fund, context);
    const schedule = schedules.slice().sort((a, b) => String(b.publishedAt || "").localeCompare(String(a.publishedAt || "")))[0] || null;
    // 年度休市名单先在原文里核一遍：核得出来，就把它从额度时间线剔除（它不改额度）；
    // 核不出来（抓不到/格式变了）仍按未解析公告对待 → 时间线 stale + unknown/D，不拿旧额度顶上。
    const holidayDates = schedule ? await loadHolidayDates(this, schedule, fund, context) : null;
    const applicable = holidayDates || !schedule ? candidates : [...candidates, schedule];
    if (!applicable.length) throw new Error("no applicable official limit notice found");
    const timeline = await updateNoticeTimeline({ adapter: this, fund, context, candidates: applicable, fetchCandidate: async (candidate) => {
      const article = await context.fetchResource(candidate.url, { allowedHosts: this.allowedHosts, timeoutMs: context.timeoutMs });
      const documentUrl = extractDocumentUrl(resourceToHtml(article), article.finalUrl);
      if (!documentUrl) throw new Error("official notice has no supported attachment");
      candidate.pageUrl ||= candidate.url;
      candidate.url = documentUrl;
      return context.fetchResource(documentUrl, { allowedHosts: this.allowedHosts, timeoutMs: context.timeoutMs });
    } });
    if (!timeline) return [this.unknownRow(fund, context.observedAt, listUrl)];
    // 名单当天境外市场休市，申购/赎回/定投整体暂停（次日自动恢复），但额度公告本身仍有效，
    // 所以只改这一天展示的状态，不往事件时间线里写 suspend-all（否则会一直停在那天）。
    const today = shanghaiDate(context.observedAt);
    if (holidayDates && (timeline.status === "limited" || timeline.status === "open") && holidayDates.has(today)) {
      return [{ ...timeline, status: "suspended", limitAmount: null, effectiveDate: today, temporarySuspension: "境外市场休市" }];
    }
    return [timeline];
  } catch (error) {
    context.warnings.push(`${fund.code} ccb notices: ${error.message}`);
    if (readEventCache(context.eventCacheDir, this.id, fund.code).length && context.noticeHealth) context.noticeHealth.cacheFallbacks += 1;
    const timeline = await updateNoticeTimeline({ adapter: this, fund, context, candidates: [], indexChecked: false });
    if (timeline) return [timeline];
    return [this.unknownRow(fund, context.observedAt, listUrl)];
  }
};

module.exports = adapter;
module.exports.discoverNoticeCandidates = discoverNoticeCandidates;
module.exports.discoverHolidaySchedules = discoverHolidaySchedules;
module.exports.extractDocumentUrl = extractDocumentUrl;
module.exports.holidayDatesFromText = holidayDatesFromText;
module.exports.isHolidayScheduleNotice = isHolidayScheduleNotice;
module.exports.latestLimitNotice = latestLimitNotice;
module.exports.shanghaiDate = shanghaiDate;
