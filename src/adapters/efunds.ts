"use strict";
const { OfficialDirectAdapter } = require("./base");
const { htmlToText } = require("../parser");

// 2026-12-24: e.efunds.com.cn 的网上交易页（/cart/aips、/cart/subscriptions）全部 302 到登录首页，
// 匿名不可访问。改抓官网公开产品页 www.efunds.com.cn/fund/<code>.shtml 的「购买/定投」头部横幅：
// 该横幅就是官网直销购买入口的状态，横幅标签 + 气泡文案即该份额的直销交易状态。
const BUY_AVAILABLE = "EFUNDS_OFFICIAL_BUY_ENABLED";

function buyButtonDisabled(segment) {
  const match = /<button\b[^>]*>[\s\S]{0,160}?购买\s*<\/button>/.exec(segment);
  if (!match) return null;
  return /is-disabled/.test(match[0].split(">")[0]);
}

function bannerSnapshot(html) {
  const labelsAt = html.search(/e-detail-banner__labels/);
  if (labelsAt < 0) return null;
  const sectionEnd = html.indexOf("</section>", labelsAt);
  const end = sectionEnd > labelsAt ? sectionEnd : Math.min(html.length, labelsAt + 6000);
  const block = html.slice(labelsAt, end);
  const head = html.slice(Math.max(0, labelsAt - 8000), labelsAt);
  const labelsText = htmlToText(block);
  const buyDisabled = buyButtonDisabled(head);
  const lines = [`易方达官网产品页交易状态`, labelsText];
  if (buyDisabled === false) lines.push(BUY_AVAILABLE);
  if (buyDisabled === null && !/暂停|限额|限购/.test(labelsText)) return null;
  return lines.join("\n");
}

function parseEfundsStatus(text) {
  if (/暂停(申购|申赎|大额申购)(提醒|，|、|。|$)/.test(text)) return "suspended";
  if (/(限大额|限额申购|限购)/.test(text)) return "limited";
  if (text.includes(BUY_AVAILABLE)) return "open";
  return "unknown";
}

// 官网横幅里另有一类「暂停申赎提醒」，原因写的是港股通下午不提供服务或境外市场休市。
// 这种暂停是当日安排，当天确实买不了（状态仍是 suspended），但下一交易日通常自动恢复，
// 不能和额度/产品层面的长期暂停混为一谈：按页面要求标出「临时」。
function temporarySuspensionReason(text) {
  const compact = String(text || "").replace(/\s+/g, "");
  if (!/暂停/.test(compact)) return null;
  if (/港股通/.test(compact)) return "港股通当日不提供服务";
  if (/境外(?:市场)?休市/.test(compact)) return "境外市场休市";
  return null;
}

class EfundsAdapter extends OfficialDirectAdapter {
  constructor(spec: ConstructorParameters<typeof OfficialDirectAdapter>[0]) { super(spec); }

  async parseResource(resource, fund, source, observedAt) {
    if (/html/i.test(resource.contentType || "")) {
      const html = String(resource.bytes.toString("utf8"));
      const snapshot = bannerSnapshot(html);
      // 登录页/首页没有交易横幅，按原样交给通用链路 → unknown/D（失败关闭）。
      if (snapshot) {
        const rows = await super.parseResource({ bytes: Buffer.from(snapshot), contentType: "text/html", finalUrl: resource.finalUrl }, fund, source, observedAt);
        const temporary = temporarySuspensionReason(snapshot);
        if (temporary) {
          for (const row of rows) {
            if (row.status === "suspended") row.temporarySuspension = temporary;
          }
        }
        return rows;
      }
    }
    return super.parseResource(resource, fund, source, observedAt);
  }
}

module.exports = new EfundsAdapter({
  id: "efunds",
  manager: "易方达基金",
  allowedHosts: ["efunds.com.cn"],
  defaultSource: (f) => `https://www.efunds.com.cn/fund/${f.code}.shtml`,
  parseStatus: parseEfundsStatus
});
