"use strict";

const { fetchResource } = require("./http");
const { focusText, parseAmount, resourceToText } = require("./parser");

// 天天基金把「平台不代销该份额」和「基金暂停申购」写在两个不同位置：
// - 「交易状态：」后面是基金层面的申购状态（暂停申购 / 限大额 / 开放申购）；
// - 另有一句「该基金暂不开放购买」，表达的是这个平台不卖该份额（美元份额、F 类等）。
// 前者的优先级更高：`000055` 交易状态本身就是「暂停申购」，后面同样挂着这句提示，
// 那是暂停的结果而不是平台不代售的原因。只有交易状态不是暂停时，这句提示才算平台不代售。
function parseEastmoneyTrade(text) {
  const index = text.indexOf("交易状态");
  if (index < 0) return { status: "unknown", notSold: false };
  const notSold = /(?:该基金)?暂不开放购买/.test(text.slice(index, index + 400));
  const stop = text.indexOf("开放赎回", index);
  const cell = text.slice(index, stop > index && stop - index < 90 ? stop : index + 90);
  let status = "unknown";
  if (/暂停申购|停止申购|不可购买/.test(cell)) status = "suspended";
  else if (/限大额|限额申购|限制大额申购|限购/.test(cell)) status = "limited";
  else if (/开放申购|开放购买/.test(cell)) status = "open";
  return { status, notSold };
}

async function collectEastmoney(fund, context) {
  const url = `https://fund.eastmoney.com/${fund.code}.html`;
  try {
    const resource = await context.fetchResource(url, { allowedHosts: ["eastmoney.com"], timeoutMs: context.timeoutMs });
    const fullText = await resourceToText(resource);
    const tradeIndex = fullText.indexOf("交易状态");
    const text = tradeIndex >= 0 ? fullText.slice(tradeIndex, tradeIndex + 500) : focusText(fullText, fund, 500);
    const amount = parseAmount(text);
    const trade = parseEastmoneyTrade(text);
    let status = trade.status === "suspended" ? "suspended" : (trade.notSold ? "not-sold" : trade.status);
    if (status === "limited" && !amount) status = "unknown";
    const reason = status === "not-sold"
      ? "public sales page states the platform does not offer this share class; it is not evidence of a fund-level suspension"
      : (status === "unknown" ? "public sales page shape was not safely parsed" : "current public agency sales page; logged-in order submission was not tested");
    const notes = status === "not-sold"
      ? ["The platform does not sell this share class; the fund itself may still accept purchases elsewhere."]
      : (status === "unknown" ? ["An unknown result is not evidence that purchases are open."] : []);
    return {
      fundCode: fund.code, fundName: fund.name, manager: fund.manager, index: fund.index || "nasdaq100", strategy: fund.strategy || "unknown", currency: amount?.currency || fund.currency || "CNY", shareClass: fund.shareClass || "",
      channel: { kind: "agency", access: "eastmoney", name: "天天基金" }, status, limitAmount: amount?.amount || null,
      observedAt: context.observedAt, source: { url: resource.finalUrl, kind: "public-sales-page", adapter: "eastmoney" },
      reliability: { grade: status === "unknown" ? "D" : "B", reason },
      notes
    };
  } catch (error) {
    context.warnings.push(`${fund.code} eastmoney: ${error.message}`);
    return {
      fundCode: fund.code, fundName: fund.name, manager: fund.manager, index: fund.index || "nasdaq100", strategy: fund.strategy || "unknown", currency: fund.currency || "CNY", shareClass: fund.shareClass || "",
      channel: { kind: "agency", access: "eastmoney", name: "天天基金" }, status: "unknown", limitAmount: null,
      observedAt: context.observedAt, source: { url, kind: "public-sales-page", adapter: "eastmoney" },
      reliability: { grade: "D", reason: "agency source unavailable" }, notes: ["Retry later or verify in the distributor app."]
    };
  }
}

function collectManual(fund, observedAt, warnings) {
  const now = Date.parse(observedAt);
  return (fund.manualChannels || []).flatMap((item) => {
    const verified = Date.parse(item.verifiedAt || "");
    const expires = Date.parse(item.expiresAt || "");
    if (!Number.isFinite(verified) || !Number.isFinite(expires) || verified > now || expires <= now) {
      warnings.push(`${fund.code} ignored expired/invalid manual channel ${item.channel?.access || "unknown"}`);
      return [];
    }
    return [{ fundCode: fund.code, fundName: fund.name, manager: fund.manager, index: fund.index || "nasdaq100", strategy: fund.strategy || "unknown", currency: item.currency || fund.currency || "CNY", shareClass: fund.shareClass || "",
      channel: item.channel, status: item.status, limitAmount: item.limitAmount ?? null, observedAt, source: { url: item.sourceUrl, kind: "manual-verification", adapter: "manual" },
      reliability: { grade: "C", reason: `manually verified at ${item.verifiedAt}; expires at ${item.expiresAt}` }, notes: item.notes || [] }];
  });
}

module.exports = { collectEastmoney, collectManual, parseEastmoneyTrade };
