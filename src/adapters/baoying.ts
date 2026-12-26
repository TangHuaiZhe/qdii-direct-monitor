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
// 列出当年境外休市日（并说明自下一开放日恢复）。产品页在这段时间里整体显示「暂停申购赎回」。
function hasHolidayPolicy(payload, observedAt) {
  const year = String(observedAt || "").slice(0, 4) || String(new Date().getUTCFullYear());
  const records = payload?.data?.list || [];
  return records.some((record) =>
    typeof record?.title === "string" &&
    record.title.includes(`${year}年境外主要市场节假日`) &&
    /非交易日/.test(record.title) &&
    /暂停申购/.test(record.title) &&
    !/恢复/.test(record.title)
  );
}

function clearMarkers(rows) {
  for (const row of rows) delete row.scheduledPageSuspension;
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
        const scheduled = hasHolidayPolicy(payload, context.observedAt);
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
        for (const row of rows) {
          if (!row.scheduledPageSuspension) continue;
          delete row.scheduledPageSuspension;
          if (tagScheduled && row.status === "suspended" && row.source?.kind === "product") {
            row.temporarySuspension = SCHEDULED_TEMPORARY_REASON;
          }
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
