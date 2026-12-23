"use strict";

import type { CollectorContext, DirectChannel, Fund, FundStatus, ObservationInput, OfficialSource, Resource } from "../types";

const { fetchResource } = require("../http");
const { explicitlyUnlimited, extractMentionedCodes, extractPdfLinks, extractRelevantLinks, focusText, inferChannels, parseEffectiveDate, parseLimitEvent, parseResumeNotice, parseScopedNoticeLimit, parseStatus, resourceToHtml, resourceToText } = require("../parser");

class OfficialDirectAdapter {
  id: string;
  manager: string;
  allowedHosts: string[];
  defaultSource: (fund: Fund) => string;
  detailSource?: (fund: Fund) => string;
  focus?: (text: string, fund: Fund) => string;
  parseAmount?: (text: string, fund: Fund) => { amount: number; currency: string } | null;
  parseStatus?: (text: string, fund: Fund) => FundStatus;

  constructor(spec: { id: string; manager: string; allowedHosts: string[]; defaultSource: (fund: Fund) => string; detailSource?: (fund: Fund) => string; focus?: (text: string, fund: Fund) => string; parseAmount?: (text: string, fund: Fund) => { amount: number; currency: string } | null; parseStatus?: (text: string, fund: Fund) => FundStatus }) { Object.assign(this, spec); }

  salesUrl(fund: Fund): string | null {
    const resolve = this.detailSource || this.defaultSource;
    return resolve ? resolve(fund) : null;
  }

  async parseResource(resource: Resource, fund: Fund, source: OfficialSource, observedAt: string): Promise<ObservationInput[]> {
    const fullText = await resourceToText(resource);
    const text = this.focus ? this.focus(fullText, fund) : focusText(fullText, fund);
    const mentionedCodes = source.kind === "notice" ? extractMentionedCodes(fullText) : [];
    const appliesToFund = !mentionedCodes.length || mentionedCodes.includes(fund.code);
    const scoped = appliesToFund && source.kind === "notice" && !this.parseAmount ? parseScopedNoticeLimit(fullText, fund) : undefined;
    const event = appliesToFund && !this.parseAmount
      ? (scoped === undefined ? parseLimitEvent(text, fund) : (mentionedCodes.includes(fund.code) ? scoped : null))
      : null;
    const amount = appliesToFund ? (this.parseAmount ? this.parseAmount(text, fund) : event) : null;
    const inferredChannels = inferChannels(text);
    let channels = (source.channels || (source.channel ? [source.channel] : inferredChannels.filter((channel) => channel.kind === "direct"))) as DirectChannel[];
    if (!channels.length) channels = [{ kind: "direct", access: "all" }];
    const statusOnPage: FundStatus = this.parseStatus ? this.parseStatus(text, fund) : parseStatus(text);
    // Generic notice parsing cannot assign a dealer-only clause to a direct entry.
    const unboundAgencyScope = source.kind === "notice" && !this.parseAmount &&
      /代销渠道|代销机构|非直销|其他销售渠道/.test(fullText.replace(/\s+/g, ""));
    const validAmount = amount?.currency === (fund.currency || "CNY") && Number.isFinite(amount.amount) && amount.amount > 0;
    const noLimit = scoped === undefined && !amount && explicitlyUnlimited(text);
    // Resumption notices ("恢复申购…") are scoped by the per-share-class table, so they are read off fullText.
    const resumed = appliesToFund && source.kind === "notice" ? parseResumeNotice(fullText, fund) : null;
    let status: FundStatus = "unknown";
    if (appliesToFund && !unboundAgencyScope) {
      if (statusOnPage === "suspended" || statusOnPage === "unavailable") status = statusOnPage;
      else if (validAmount) status = "limited";
      else if (statusOnPage !== "limited" && noLimit) status = "open";
      else if (resumed) status = "open";
      else if (statusOnPage === "open" && this.parseStatus && source.kind !== "notice" && !amount) status = "open";
    }
    const explicitChannel = Boolean(source.channels || source.channel || inferredChannels.some((channel) => channel.kind === "direct"));
    const grade = ["product", "current-status"].includes(source.kind) && explicitChannel ? "A" : (explicitChannel ? "B" : "C");
    return channels.map((channel): ObservationInput => ({
      fundCode: fund.code, fundName: fund.name, manager: fund.manager, index: fund.index || "nasdaq100", strategy: fund.strategy || "unknown", currency: fund.currency || "CNY",
      shareClass: fund.shareClass || "", channel, status, limitAmount: status === "limited" ? amount.amount : null,
      accountBasis: "single-fund-account-daily-cumulative", observedAt, effectiveDate: source.effectiveDate || event?.effectiveDate || resumed?.effectiveDate || parseEffectiveDate(fullText),
      salesUrl: this.salesUrl(fund),
      source: { url: resource.finalUrl, kind: source.kind || "notice", adapter: this.id },
      reliability: { grade: status === "unknown" ? "D" : grade, reason: status === "unknown" ? "page fetched but current channel limit was not safely parsed" : this.reliabilityReason(source, explicitChannel) },
      notes: status === "unknown" ? ["No current, channel-specific amount could be established; do not treat as purchasable."] : []
    }));
  }

  reliabilityReason(source: OfficialSource, explicitChannel: boolean): string {
    if (source.kind === "product" && explicitChannel) return "current official product page explicitly identifies the channel";
    if (explicitChannel) return "official notice/page explicitly identifies the channel; actual logged-in transaction was not tested";
    return "official text implies a limit but channel scope is not explicit";
  }

  async collect(fund: Fund, context: CollectorContext): Promise<ObservationInput[]> {
    const sources = fund.officialSources?.length ? fund.officialSources : [{ url: this.defaultSource(fund), kind: "product", followLinks: true }];
    const rows: ObservationInput[] = [];
    for (const source of sources.filter((s) => s.url)) {
      try {
        const resource = await context.fetchResource(source.url, { allowedHosts: this.allowedHosts, timeoutMs: context.timeoutMs });
        rows.push(...await this.parseResource(resource, fund, source, context.observedAt));
        if (source.followLinks && /html/i.test(resource.contentType)) {
          const links = extractRelevantLinks(resourceToHtml(resource), resource.finalUrl, fund);
          for (const link of links) {
            try {
              const child = await context.fetchResource(link.url, { allowedHosts: this.allowedHosts, timeoutMs: context.timeoutMs });
              rows.push(...await this.parseResource(child, fund, { kind: "notice", effectiveDate: link.publishedAt || undefined }, context.observedAt));
              if (/html/i.test(child.contentType)) {
                for (const pdfUrl of extractPdfLinks(resourceToHtml(child), child.finalUrl)) {
                  try {
                    const pdf = await context.fetchResource(pdfUrl, { allowedHosts: this.allowedHosts, timeoutMs: context.timeoutMs });
                    rows.push(...await this.parseResource(pdf, fund, { kind: "notice", effectiveDate: link.publishedAt || undefined }, context.observedAt));
                  } catch (error) { context.warnings.push(`${fund.code} linked PDF failed: ${error.message}`); }
                }
              }
            } catch (error) { context.warnings.push(`${fund.code} linked notice failed: ${error.message}`); }
          }
        }
      } catch (error) {
        context.warnings.push(`${fund.code} ${this.id}: ${error.message}`);
      }
    }
    if (rows.length) return rows;
    return [this.unknownRow(fund, context.observedAt, sources[0]?.url || null)];
  }

  unknownRow(fund: Fund, observedAt: string, url: string | null): ObservationInput {
    return { fundCode: fund.code, fundName: fund.name, manager: fund.manager, index: fund.index || "nasdaq100", strategy: fund.strategy || "unknown", currency: fund.currency || "CNY", shareClass: fund.shareClass || "",
      channel: { kind: "direct", access: "all" }, status: "unknown", limitAmount: null, observedAt,
      accountBasis: "single-fund-account-daily-cumulative", effectiveDate: null,
      salesUrl: this.salesUrl(fund),
      source: url ? { url, kind: "fallback", adapter: this.id } : null,
      reliability: { grade: "D", reason: "official source unavailable or not parseable" }, notes: ["Manual confirmation in the manager app/site may be required."] };
  }
}

function createAdapter(spec: ConstructorParameters<typeof OfficialDirectAdapter>[0]) { return new OfficialDirectAdapter(spec); }
export { OfficialDirectAdapter, createAdapter, fetchResource };
