"use strict";
const { OfficialDirectAdapter } = require("./base");
const { resourceToText } = require("../parser");
const { recordTimelineHealth } = require("../notice-events");

const API_HOST = "www.byfunds.com";
const API_ROOT = `http://${API_HOST}/ws-business-server/fund`;

// 产品页「基金状态」同时暂停申购与赎回（“暂停申购赎回”），是境外休市/非交易日这类
// 日程性暂停的写法；真正的额度暂停只停申购，赎回照常。
const SCHEDULED_SUSPENSION = /暂停申购(?:、|和|及|与)?赎回/;
const SCHEDULED_TEMPORARY_REASON = "境外市场休市或非交易日";

function decodeJson(resource) {
  return JSON.parse(new TextDecoder("utf-8").decode(resource.bytes));
}

function pickLatestNotice(payload) {
  const records = payload?.data?.list || [];
  return records.find((record) =>
    record.title &&
    record.pubDate &&
    /宝盈纳斯达克100/.test(record.title) &&
    /(调整大额申购|限制.*申购|暂停申购|恢复申购|限额)/.test(record.title) &&
    !/节假日|非交易日/.test(record.title)
  ) || null;
}

// 宝盈每年发一份「YYYY年境外主要市场节假日及非交易日暂停申购、赎回等交易类业务的公告」，
// 列出当年境外休市日（并说明自下一开放日恢复）。产品页在这些日子里整体显示「暂停申购赎回」。
function findHolidayPolicy(payload, observedAt) {
  const year = String(observedAt || "").slice(0, 4) || String(new Date().getUTCFullYear());
  const records = payload?.data?.list || [];
  return records.find((record) =>
    typeof record?.title === "string" &&
    record.title.includes(`${year}年境外主要市场节假日`) &&
    /非交易日/.test(record.title) &&
    /暂停申购/.test(record.title) &&
    !/恢复/.test(record.title)
  ) || null;
}

function hasHolidayPolicy(payload, observedAt) {
  return Boolean(findHolidayPolicy(payload, observedAt));
}

// 年度公告正文把休市日排成「2026年12月25日 美国圣诞节」这样的行；PDF 抽文后日期与名称之间
// 常夹全角空格，先去掉所有空白再按「日期紧跟美国」取，避免把公告落款日期算进去。
function holidayDatesFromText(text) {
  const compact = String(text || "").replace(/\s+/g, "");
  const dates = new Set();
  const pattern = /(\d{4})年(\d{1,2})月(\d{1,2})日(?=美国)/g;
  let match;
  while ((match = pattern.exec(compact)) !== null) {
    const [, year, month, day] = match;
    dates.add(`${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`);
  }
  return dates;
}

// 公告口径是「处于沪深交易日的下列境外休市日暂停申购、赎回」，已剔除与沪深休市重合的日期，
// 所以暂停窗口就是名单里的那几天本身；换算到北京时间判断今天是否落在名单内。
function shanghaiDate(observedAt) {
  const stamp = Date.parse(observedAt || new Date().toISOString());
  const resolved = Number.isNaN(stamp) ? new Date() : new Date(stamp);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" })
    .format(resolved);
}

function clearMarkers(rows) {
  for (const row of rows) {
    delete row.scheduledPageSuspension;
    delete row.staleScheduledPage;
  }
}

async function loadHolidayDates(policy, context, fund, allowedHosts) {
  try {
    const path = policy.attachmentUrl || policy.url;
    if (!path) return null;
    const pdf = await context.fetchResource(new URL(path, `http://${API_HOST}/`).toString(), {
      allowedHosts, timeoutMs: context.timeoutMs
    });
    const dates = holidayDatesFromText(await resourceToText(pdf));
    return dates.size ? dates : null;
  } catch (error) {
    context.warnings.push(`${fund.code} baoying holiday dates: ${error.message}`);
    return null;
  }
}

class BaoyingAdapter extends OfficialDirectAdapter {
  constructor(spec) { super(spec); }

  async parseResource(resource, fund, source, observedAt) {
    const rows = await super.parseResource(resource, fund, source, observedAt);
    if (source?.kind === "product" && /html/i.test(resource.contentType || "")) {
      const compact = String(await resourceToText(resource)).replace(/\s+/g, "");
      if (SCHEDULED_SUSPENSION.test(compact)) {
        for (const row of rows) row.scheduledPageSuspension = true;
      }
    }
    return rows;
  }

  async collect(fund, context) {
    const rows = await super.collect(fund, context);
    try {
      const info = await context.fetchResource(`${API_ROOT}/getFundInfo?productCode=${encodeURIComponent(fund.code)}`, {
        allowedHosts: this.allowedHosts, timeoutMs: context.timeoutMs
      });
      const productId = decodeJson(info)?.data?.productId;
      if (productId) {
        const announcements = await context.fetchResource(`${API_ROOT}/productAnn?productId=${encodeURIComponent(productId)}&pageNum=1&pageSize=100&isPreview=&keyword=&selectTime=&type=&oldType=0`, {
          allowedHosts: this.allowedHosts, timeoutMs: context.timeoutMs
        });
        const payload = decodeJson(announcements);
        const holidayPolicy = findHolidayPolicy(payload, context.observedAt);
        const scheduled = Boolean(holidayPolicy);
        const notice = pickLatestNotice(payload);
        if (notice) {
          const path = notice.attachmentUrl || notice.url;
          if (path) {
            const pdf = await context.fetchResource(new URL(path, `http://${API_HOST}/`).toString(), {
              allowedHosts: this.allowedHosts, timeoutMs: context.timeoutMs
            });
            const parsed = await this.parseResource(pdf, fund, {
              kind: "notice",
              channel: { kind: "direct", access: "web" }
            }, context.observedAt);
            rows.push(...parsed);
            recordTimelineHealth(context, this.id, fund.code, String(notice.pubDate || "").slice(0, 10) || null,
              parsed.find((row) => row.status !== "unknown")?.effectiveDate || null);
          }
        }
        // 只有当年那份日程公告存在、且最新申购类公告仍是一份限额公告（不是暂停申购公告）时，
        // 页面上的「暂停申购赎回」才能解释成境外休市/非交易日；否则按普通暂停处理。
        const governingSuspension = Boolean(notice && /暂停申购/.test(notice.title));
        const tagScheduled = Boolean(notice) && scheduled && !governingSuspension;
        // 再把「今天是否真在名单里」核一遍：名单只含沪深照常交易、境外休市的那些日子。
        // 名单之外页面还挂着「暂停申购赎回」，说明产品页没跟着恢复，不能拿它盖掉仍有效的限额公告。
        const holidayDates = scheduled ? await loadHolidayDates(holidayPolicy, context, fund, this.allowedHosts) : null;
        const today = holidayDates ? shanghaiDate(context.observedAt) : null;
        const onScheduledDate = holidayDates ? holidayDates.has(today) : null;
        const noticeSettled = rows.some((row) => row.source?.kind === "notice" && row.status === "limited");
        for (const row of rows) {
          if (!row.scheduledPageSuspension) continue;
          delete row.scheduledPageSuspension;
          if (!tagScheduled || row.status !== "suspended" || row.source?.kind !== "product") continue;
          if (onScheduledDate === false && noticeSettled) {
            row.staleScheduledPage = true;
            continue;
          }
          row.temporarySuspension = SCHEDULED_TEMPORARY_REASON;
        }
        const staleRows = rows.filter((row) => row.staleScheduledPage);
        if (staleRows.length) {
          for (const row of staleRows) {
            delete row.staleScheduledPage;
            const index = rows.indexOf(row);
            if (index >= 0) rows.splice(index, 1);
          }
          context.warnings.push(`${fund.code} baoying page still shows 暂停申购赎回 but ${today} is not a declared non-trading day; using the governing limit notice`);
        }
      }
    } catch (error) {
      clearMarkers(rows);
      context.warnings.push(`${fund.code} baoying notices: ${error.message}`);
    }
    clearMarkers(rows);
    return rows;
  }
}

const adapter = new BaoyingAdapter({
  id: "baoying",
  manager: "宝盈基金",
  allowedHosts: ["byfunds.com"],
  defaultSource: (f) => `http://www.byfunds.com/fundDetail/${f.code}/index.html`
});

module.exports = adapter;
module.exports.pickLatestNotice = pickLatestNotice;
module.exports.hasHolidayPolicy = hasHolidayPolicy;
module.exports.findHolidayPolicy = findHolidayPolicy;
module.exports.holidayDatesFromText = holidayDatesFromText;
module.exports.shanghaiDate = shanghaiDate;
