"use strict";
const { createAdapter } = require("./base");
const { normalizeExtractedText, parseLimitEvent } = require("../parser");
const { updateNoticeTimeline } = require("../notice-events");

const API_URL = "https://www.dcfund.com.cn/servlet/json";
// The base adapter hands both `defaultSource` and `detailSource` the whole fund object
// (`resolve(fund)`), so these helpers must read `fund.code`; taking a bare code published
// "...?product_code=[object Object]" as the sales entry.
const PRODUCT_URL = (fund) => `https://download.dcfund.com.cn/main/fund/productdetail/index.shtml?product_code=${fund.code}`;
const REFERER_URL = (fund) => `https://www.dcfund.com.cn/main/fund/productdetail/index.shtml?product_code=${fund.code}`;

function decodeNotices(payload) {
  const records = payload?.results?.[0]?.data;
  if (!Array.isArray(records)) throw new Error("official notice list shape changed");
  return records;
}

function discoverNoticeCandidates(payload, baseUrl) {
  const candidates = [];
  for (const record of decodeNotices(payload)) {
    const title = String(record?.title || "").replace(/\s+/g, " ").trim();
    if (!/大成纳斯达克100/.test(title)) continue;
    if (!/(申购|限额)/.test(title) || !/(调整|暂停|恢复|限制)/.test(title)) continue;
    if (/节假日|非交易日/.test(title)) continue;
    if (!record.attachment_url || !/^20\d{2}-\d{2}-\d{2}/.test(record.pub_date || "")) continue;
    let url;
    try { url = new URL(record.attachment_url, baseUrl).toString(); } catch { continue; }
    candidates.push({ manager: "大成基金", title, url, publishedAt: record.pub_date.slice(0, 10), fundCodes: [], currencyScope: "CNY", shareClasses: [],
      eventHint: /恢复申购/.test(title) ? "resume" : (/暂停申购/.test(title) && !/大额/.test(title) ? "suspend-all" : "unknown") });
  }
  return [...new Map(candidates.map((candidate) => [candidate.url, candidate])).values()]
    .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt)).slice(0, 12);
}

function parseDirectAmount(text, fund) {
  const compact = normalizeExtractedText(text).replace(/\s+/g, "");
  const section = compact.match(/通过本公司直销渠道(?:（[^）]*）)?申购本基金([^，。；]+)/)?.[1];
  if (section) {
    const match = section.match(/^((?:[A-Z]类(?:或|及|、)?)+)份额单日单个基金账户的申购及定期定额投资累计金额应不超过([\d,]+(?:\.\d+)?)元人民币$/);
    if (!match || !match[1].includes(fund.shareClass + "类") || fund.currency !== "CNY") return null;
    const amount = Number(match[2].replace(/,/g, ""));
    return Number.isFinite(amount) && amount > 0 ? { amount, currency: "CNY" } : null;
  }
  if (/代销渠道|代销机构|非直销|其他销售渠道/.test(compact)) return null;
  return parseLimitEvent(text, fund);
}

const adapter = createAdapter({
  id: "dacheng",
  manager: "大成基金",
  allowedHosts: ["dcfund.com.cn"],
  focus: (text) => text,
  parseAmount: parseDirectAmount,
  defaultSource: PRODUCT_URL,
  detailSource: PRODUCT_URL
});

adapter.collect = async function collect(fund, context) {
  const productUrl = PRODUCT_URL(fund.code);
  try {
    const resource = await context.fetchResource(API_URL, {
      allowedHosts: this.allowedHosts, timeoutMs: context.timeoutMs,
      method: "POST", body: new URLSearchParams({ funcNo: "742003", product_code: fund.code, curtPageNo: "1", numPerPage: "50", _tksendtype: "post" }).toString(),
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "https://www.dcfund.com.cn",
        referer: REFERER_URL(fund),
        "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120 Safari/537.36"
      }
    });
    const payload = JSON.parse(new TextDecoder("utf-8").decode(resource.bytes));
    const candidates = discoverNoticeCandidates(payload, "https://www.dcfund.com.cn");
    if (!candidates.length) throw new Error("no applicable official subscription notice found");
    const timeline = await updateNoticeTimeline({ adapter: this, fund, context, candidates });
    if (timeline) return [timeline];
    throw new Error("latest official subscription notice was not safely parsed");
  } catch (error) {
    context.warnings.push(`${fund.code} dacheng notices: ${error.message}`);
    return [this.unknownRow(fund, context.observedAt, productUrl)];
  }
};

module.exports = adapter;
module.exports.discoverNoticeCandidates = discoverNoticeCandidates;
