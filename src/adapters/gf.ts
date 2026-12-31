"use strict";
const { createAdapter } = require("./base");
const { resourceToText } = require("../parser");
const { readEventCache, updateNoticeTimeline } = require("../notice-events");

// 广发每年 12 月底另发一份「YYYY年境外主要交易市场节假日暂停申购赎回等业务的公告」，
// 正文只列当年境外休市日（日期带年份，PDF 抽文本时数字之间会插空格），不改额度。
// 它标题里带「暂停申购」，若不单独剥离，就会被当成额度公告送进事件时间线，
// 解析不出限额 → 时间线 stale + 直连行降成 unknown/D。
const HOLIDAY_SCHEDULE_TITLE = /(\d{4})年[^。]{0,40}(?:境外主要(?:交易)?市场)?(?:节假日|休市|非交易日)[^。]{0,40}暂停申购/;
const HOLIDAY_TEMPORARY_REASON = "境外市场休市";

function isHolidayScheduleNotice(notice) {
  return HOLIDAY_SCHEDULE_TITLE.test(String(notice?.title || ""));
}

function holidayYearFromTitle(title) {
  return String(title || "").match(HOLIDAY_SCHEDULE_TITLE)?.[1] || null;
}

// 正文日期写作「2027 年 1 月 1 8 日」，抽出来是「202 7 年 1 月 1 8 日」，先去空格再匹配。
// 落款「2026年12月31日」年份与名单不同，按目标年份过滤掉，否则会把发文日当成休市日。
function holidayDatesFromText(text, year) {
  const dates = new Set();
  const target = String(year || "");
  if (!/^\d{4}$/.test(target)) return dates;
  const compact = String(text || "").replace(/\s+/g, "");
  const add = (month, day) => {
    const m = Number(month);
    const d = Number(day);
    if (m < 1 || m > 12 || d < 1 || d > 31) return;
    dates.add(`${target}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`);
  };
  for (const match of compact.matchAll(/(\d{4})年(\d{1,2})月(\d{1,2})日/g)) if (match[1] === target) add(match[2], match[3]);
  // 少数写法年份只在标题、正文日期不带年份；后顾断言排除带年份的那一份。
  for (const match of compact.matchAll(/(?<![年\d])(\d{1,2})月(\d{1,2})日/g)) add(match[1], match[2]);
  return dates;
}

function shanghaiDate(observedAt) {
  const stamp = Date.parse(observedAt || new Date().toISOString());
  const resolved = Number.isNaN(stamp) ? new Date() : new Date(stamp);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" })
    .format(resolved);
}

function decodeNoticeRecords(text) {
  const match = String(text || "").match(/var FundPost\d+\s*=\s*(\{[\s\S]*?\});/);
  if (!match) return [];
  const records = [];
  const pattern = /"DOCTITLE":"((?:\\.|[^"\\])*)","DOCPUBURL":"((?:\\.|[^"\\])*)"(?:\.replace\([^)]*\))?,"DOCRELTIME":"([^"]*)"/g;
  let item;
  while ((item = pattern.exec(match[1]))) {
    if (!item[1] || !item[2]) continue;
    records.push({ title: item[1], url: item[2], date: item[3].slice(0, 10).replace(/\./g, "-") });
  }
  return records;
}

function noticeAppliesToFund(title, fund) {
  const scope = title.match(/((?:[A-Z]类(?:[、和及与])?)+)(?:基金)?(?:人民币|美元)?份额/);
  if (scope && fund.shareClass && !scope[1].includes(fund.shareClass + "类")) return false;
  if (/美元份额/.test(title)) return fund.currency === "USD";
  if (/人民币份额/.test(title)) return fund.currency === "CNY";
  if (/人民币/.test(title)) return fund.currency === "CNY";
  if (/美元/.test(title)) return fund.currency === "USD";
  return true;
}

function pickLatestNotice(text, fund) {
  return decodeNoticeRecords(text).find((notice) =>
    !isHolidayScheduleNotice(notice) &&
    noticeAppliesToFund(notice.title, fund) &&
    /纳斯达克100.*联接基金|纳指100ETF联接/.test(notice.title) &&
    /(暂停申购|恢复申购|限制申购|限额|调整大额申购)/.test(notice.title)
  ) || null;
}

function discoverNoticeCandidates(text, fund) {
  return decodeNoticeRecords(text).filter((notice) =>
    !isHolidayScheduleNotice(notice) &&
    noticeAppliesToFund(notice.title, fund) &&
    /纳斯达克100.*联接基金|纳指100ETF联接/.test(notice.title) &&
    /(暂停申购|恢复申购|限制申购|限额|调整大额申购)/.test(notice.title)
  ).map((notice) => {
    const url = notice.url.replace(/^http:/, "https:");
    const eventHint = /继续暂停申购/.test(notice.title) ? "confirm-restriction" : (/恢复申购/.test(notice.title) ? "resume" : (/暂停申购/.test(notice.title) && !/大额/.test(notice.title) ? "suspend-all" : "unknown"));
    return {
      manager: "广发基金", title: notice.title, url,
      ...(eventHint === "confirm-restriction" ? { cacheKey: `${url}#events-v4` } : {}),
      publishedAt: notice.date || null, fundCodes: [],
      currencyScope: /美元/.test(notice.title) ? "USD" : (/人民币/.test(notice.title) ? "CNY" : "all"),
      shareClasses: [], eventHint
    };
  }).slice(0, 12);
}

// 年度休市日程公告单独收集：既不进额度候选，也不参与「最新公告已解析」的判定。
function discoverHolidaySchedules(text, fund) {
  return decodeNoticeRecords(text).filter((notice) =>
    isHolidayScheduleNotice(notice) &&
    noticeAppliesToFund(notice.title, fund) &&
    /纳斯达克100.*联接基金|纳指100ETF联接/.test(notice.title)
  ).map((notice) => ({
    title: notice.title,
    url: notice.url.replace(/^http:/, "https:"),
    publishedAt: notice.date || null,
    year: holidayYearFromTitle(notice.title),
    fundCodes: []
  })).slice(0, 4);
}

function scheduleAsCandidate(schedule) {
  return {
    manager: "广发基金", title: schedule.title, url: schedule.url,
    publishedAt: schedule.publishedAt, fundCodes: [],
    currencyScope: "all", shareClasses: [], eventHint: "unknown"
  };
}

async function loadHolidayDates(adapter, schedule, fund, context) {
  try {
    const document = await context.fetchResource(schedule.url, { allowedHosts: adapter.allowedHosts, timeoutMs: context.timeoutMs });
    const dates = holidayDatesFromText(await resourceToText(document), schedule.year);
    if (!dates.size) throw new Error("holiday schedule listed no dates");
    return dates;
  } catch (error) {
    context.warnings.push(`${fund.code} gf holiday schedule: ${error.message}`);
    return null;
  }
}

const adapter = createAdapter({ id: "gf", manager: "广发基金", allowedHosts: ["gffunds.com.cn"], defaultSource: (f) => `https://gfwx.gffunds.com.cn/funds/?fundcode=${f.code}` });
const collectBase = adapter.collect.bind(adapter);

adapter.collect = async function collect(fund, context) {
  const rows = await collectBase(fund, context);
  const searchUrl = `https://www.gffunds.com.cn/was5/web/search?channelid=228364&page=1&searchword=${encodeURIComponent(fund.code)}`;
  try {
    const search = await context.fetchResource(searchUrl, { allowedHosts: this.allowedHosts, timeoutMs: context.timeoutMs });
    const text = await resourceToText(search);
    const candidates = discoverNoticeCandidates(text, fund);
    const schedule = discoverHolidaySchedules(text, fund)
      .sort((a, b) => String(b.publishedAt || "").localeCompare(String(a.publishedAt || "")))[0] || null;
    // 年度休市名单先核原文：核得出来就把它从额度时间线剔除（它不改额度）；
    // 核不出来（抓不到/格式变了）仍按未解析公告对待 → stale + unknown/D，不拿旧额度顶上。
    const holidayDates = schedule ? await loadHolidayDates(this, schedule, fund, context) : null;
    const applicable = holidayDates || !schedule ? candidates : [...candidates, scheduleAsCandidate(schedule)];
    if (!applicable.length) throw new Error("no applicable official purchase notice found");
    const timeline = await updateNoticeTimeline({
      adapter: this,
      fund,
      context,
      candidates: applicable,
      fetchCandidate: async (candidate) => {
        if (candidate.eventHint === "confirm-restriction") {
          return { bytes: Buffer.from(`${fund.code} ${candidate.title}`), contentType: "text/html", finalUrl: `${candidate.url}#title` };
        }
        return context.fetchResource(candidate.url, { allowedHosts: this.allowedHosts, timeoutMs: context.timeoutMs });
      }
    });
    // 名单当天境外市场休市：申购/赎回/定投整体暂停，次日自动回到额度口径。
    // 只改当天展示，不往事件时间线写 suspend-all（否则会一直停在那天）。
    const today = shanghaiDate(context.observedAt);
    const holidayToday = Boolean(holidayDates && holidayDates.has(today));
    const suspendForHoliday = (row) => (holidayToday && (row.status === "limited" || row.status === "open"))
      ? { ...row, status: "suspended", limitAmount: null, effectiveDate: today, temporarySuspension: HOLIDAY_TEMPORARY_REASON }
      : row;
    if (timeline) rows.push(timeline);
    return rows.map(suspendForHoliday);
  } catch (error) {
    context.warnings.push(`${fund.code} gf notices: ${error.message}`);
    const cached = readEventCache(context.eventCacheDir, this.id, fund.code);
    if (cached.length && context.noticeHealth) context.noticeHealth.cacheFallbacks += 1;
    const timeline = await updateNoticeTimeline({ adapter: this, fund, context, candidates: [], indexChecked: false });
    if (timeline) rows.push(timeline);
    return rows;
  }
};

module.exports = adapter;
module.exports.discoverNoticeCandidates = discoverNoticeCandidates;
module.exports.discoverHolidaySchedules = discoverHolidaySchedules;
module.exports.holidayDatesFromText = holidayDatesFromText;
module.exports.isHolidayScheduleNotice = isHolidayScheduleNotice;
module.exports.pickLatestNotice = pickLatestNotice;
module.exports.shanghaiDate = shanghaiDate;
