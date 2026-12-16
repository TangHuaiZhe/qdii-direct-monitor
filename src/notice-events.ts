"use strict";

import type { CollectorContext, Fund, LimitEvent, NoticeCandidate, NoticeHealth, ObservationInput, Resource } from "./types";

const path = require("node:path");
const { readJson, writeAtomic } = require("./store");

const NOTICE_PARSER_VERSION = "policy-v2";
const localDate = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" });

function emptyNoticeHealth(): NoticeHealth {
  return { candidatesDiscovered: 0, newNotices: 0, parsedNotices: 0, rejectedNotices: 0, conflicts: 0, cacheFallbacks: 0, staleTimelines: 0, timelines: [] };
}

function recordTimelineHealth(context: CollectorContext, adapter: string, fundCode: string, latestRelevantNotice: string | null, latestParsedEvent: string | null, indexChecked = true, unresolved = false) {
  if (!context.noticeHealth) return;
  context.noticeHealth.timelines ||= [];
  context.noticeHealth.staleTimelines ||= 0;
  const status = !indexChecked ? "unavailable" : (unresolved || (latestParsedEvent && latestRelevantNotice && latestParsedEvent < latestRelevantNotice) ? "stale" : (!latestParsedEvent ? "empty" : "current"));
  const item = { adapter, fundCode, latestRelevantNotice, latestParsedEvent, checkedAt: indexChecked ? context.observedAt : null, status } as const;
  const index = context.noticeHealth.timelines.findIndex((entry) => entry.adapter === adapter && entry.fundCode === fundCode);
  if (index >= 0) context.noticeHealth.timelines[index] = item;
  else context.noticeHealth.timelines.push(item);
  context.noticeHealth.timelines.sort((a, b) => a.fundCode.localeCompare(b.fundCode) || a.adapter.localeCompare(b.adapter));
  context.noticeHealth.staleTimelines = context.noticeHealth.timelines.filter((entry) => entry.status === "stale").length;
}

function eventKey(event: LimitEvent): string {
  return [event.fundCode, event.shareClass || "", event.currency, event.channel.kind, event.channel.access, event.channel.name || "", event.sourceUrl].join("|");
}

function validateEvent(event: unknown): event is LimitEvent {
  if (!event || typeof event !== "object") return false;
  const item = event as LimitEvent;
  if (!/^\d{6}$/.test(item.fundCode) || !/^20\d{2}-\d{2}-\d{2}$/.test(item.effectiveAt || "")) return false;
  if (!item.channel || item.channel.kind !== "direct" || !["web", "app", "counter", "all"].includes(item.channel.access)) return false;
  if (!["set-limit", "suspend-all", "resume", "remove-limit", "confirm-restriction"].includes(item.action)) return false;
  return item.action !== "set-limit" || Boolean(Number.isFinite(item.amount) && Number(item.amount) > 0);
}

function normalizeEvent(event: LimitEvent): LimitEvent {
  return event.action === "set-limit" ? event : { ...event, amount: null };
}

function reduceLimitEvents(events: LimitEvent[]) {
  const valid = events.filter(validateEvent).sort((a, b) =>
    a.effectiveAt.localeCompare(b.effectiveAt) || String(a.publishedAt || "").localeCompare(String(b.publishedAt || "")) || a.sourceUrl.localeCompare(b.sourceUrl));
  if (!valid.length) return { state: null, conflict: null };
  for (const date of new Set(valid.map((event) => event.effectiveAt))) {
    const sameDayLimits = valid.filter((event) => event.effectiveAt === date && event.action === "set-limit");
    const amounts = new Set(sameDayLimits.map((event) => event.amount));
    if (amounts.size > 1) return { state: null, conflict: `conflicting limits effective ${date}: ${[...amounts].join(", ")}` };
  }
  let state: any = null;
  for (const event of valid) {
    // `since` keeps the date the current restriction actually started. A "继续暂停" reminder (confirm-restriction)
    // only refreshes the evidence, so it must not push the displayed effective date forward to its own publish date.
    if (event.action === "set-limit") state = { status: "limited", limitAmount: event.amount, event, since: event.effectiveAt };
    else if (event.action === "suspend-all") state = { status: "suspended", limitAmount: null, event, since: event.effectiveAt };
    else if (event.action === "remove-limit") state = { status: "open", limitAmount: null, event, since: event.effectiveAt };
    else if (event.action === "resume") state = { status: "unknown", limitAmount: null, event, since: event.effectiveAt };
    else if (state) state = { ...state, event };
    else state = { status: "unknown", limitAmount: null, event, since: event.effectiveAt };
  }
  return { state, conflict: null };
}

function cacheFile(cacheDir: string, adapter: string, fundCode: string): string {
  return path.join(cacheDir, adapter, `${fundCode}.json`);
}

function readEventCache(cacheDir: string | null | undefined, adapter: string, fundCode: string): LimitEvent[] {
  if (!cacheDir) return [];
  const value = readJson(cacheFile(cacheDir, adapter, fundCode), { events: [] });
  return Array.isArray(value?.events) ? value.events.filter(validateEvent) : [];
}

function readProcessedSources(cacheDir: string | null | undefined, adapter: string, fundCode: string): string[] {
  if (!cacheDir) return [];
  const value = readJson(cacheFile(cacheDir, adapter, fundCode), { events: [], processedSources: [] });
  const fromEvents = Array.isArray(value?.events) ? value.events.map((event) => event?.sourceUrl) : [];
  const recorded = Array.isArray(value?.processedSources) ? value.processedSources : [];
  return [...new Set([...recorded, ...fromEvents].filter((url) => typeof url === "string" && /^https:\/\//.test(url)))];
}

function mergeEventCache(cacheDir: string | null | undefined, adapter: string, fundCode: string, events: LimitEvent[], observedAt: string, applies: (event: LimitEvent) => boolean = () => true, processedSources: string[] = []): LimitEvent[] {
  const merged = new Map(readEventCache(cacheDir, adapter, fundCode).filter(applies).map((event) => {
    const normalized = normalizeEvent(event);
    return [eventKey(normalized), normalized];
  }));
  for (const event of events.filter(validateEvent)) {
    const normalized = normalizeEvent(event);
    merged.set(eventKey(normalized), normalized);
  }
  const result = [...merged.values()].sort((a, b) => a.effectiveAt.localeCompare(b.effectiveAt));
  if (cacheDir) {
    const processed = [...new Set([...readProcessedSources(cacheDir, adapter, fundCode), ...processedSources])].sort();
    writeAtomic(cacheFile(cacheDir, adapter, fundCode), { schemaVersion: 1, updatedAt: observedAt, processedSources: processed, events: result });
  }
  return result;
}

async function updateNoticeTimeline(options: {
  adapter: any;
  fund: Fund;
  context: CollectorContext;
  candidates: NoticeCandidate[];
  fetchCandidate?: (candidate: NoticeCandidate) => Promise<Resource>;
  indexChecked?: boolean;
}): Promise<ObservationInput | null> {
  const { adapter, fund, context, candidates } = options;
  if (context.noticeHealth) context.noticeHealth.candidatesDiscovered += candidates.length;
  const cachedUrls = new Set(readProcessedSources(context.eventCacheDir, adapter.id, fund.code));
  const freshEvents: LimitEvent[] = [];
  const processedSources: string[] = [];
  const unresolved: NoticeCandidate[] = [];
  const applicable = candidates.filter((candidate) =>
    (!candidate.fundCodes.length || candidate.fundCodes.includes(fund.code)) &&
    (!candidate.shareClasses.length || candidate.shareClasses.includes(fund.shareClass || "")) &&
    (!["CNY", "USD"].includes(candidate.currencyScope) || candidate.currencyScope === (fund.currency || "CNY")));
  for (const candidate of applicable) {
    const cacheKey = `${candidate.cacheKey || candidate.url}#${NOTICE_PARSER_VERSION}`;
    if (cachedUrls.has(cacheKey)) continue;
    if (context.noticeHealth) context.noticeHealth.newNotices += 1;
    try {
      const resource = options.fetchCandidate ? await options.fetchCandidate(candidate) : await context.fetchResource(candidate.url, { allowedHosts: adapter.allowedHosts, timeoutMs: context.timeoutMs });
      const parsed: ObservationInput[] = await adapter.parseResource(resource, fund, { kind: "notice", channel: { kind: "direct", access: "all" } }, context.observedAt);
      const row = parsed.find((item) => item.status !== "unknown" && item.fundCode === fund.code &&
        item.shareClass === (fund.shareClass || "") && item.currency === (fund.currency || "CNY") && item.channel.kind === "direct");
      const action = candidate.eventHint === "confirm-restriction" ? "confirm-restriction" :
        (row?.status === "limited" ? "set-limit" : (row?.status === "suspended" ? "suspend-all" : (row?.status === "open" && row.limitAmount == null ? "remove-limit" : null)));
      const effectiveAt = action === "confirm-restriction" ? candidate.publishedAt : row?.effectiveDate;
      const event = row && action && effectiveAt ? { fundCode: fund.code, shareClass: fund.shareClass || null, currency: row.currency, channel: row.channel,
        action, amount: action === "set-limit" ? row.limitAmount : null, effectiveAt,
        publishedAt: candidate.publishedAt, sourceUrl: candidate.url, sourcePageUrl: candidate.pageUrl || null, sourceAdapter: adapter.id } : null;
      if (validateEvent(event)) {
        freshEvents.push(event);
        processedSources.push(cacheKey);
        if (context.noticeHealth) context.noticeHealth.parsedNotices += 1;
        continue;
      }
    } catch (error) {
      context.warnings.push(`${fund.code} ${adapter.id} notice failed: ${error.message}`);
    }
    unresolved.push(candidate);
    if (context.noticeHealth) context.noticeHealth.rejectedNotices += 1;
  }
  const applies = (event: LimitEvent) => event.currency === (fund.currency || "CNY") && (!event.shareClass || event.shareClass === (fund.shareClass || null));
  const cached = mergeEventCache(context.eventCacheDir, adapter.id, fund.code, freshEvents, context.observedAt, applies, processedSources);
  const today = localDate.format(new Date(context.observedAt));
  const { state, conflict } = reduceLimitEvents(cached.filter((event) => event.effectiveAt <= today));
  const latestFirst = (a: NoticeCandidate, b: NoticeCandidate) => String(b.publishedAt || "").localeCompare(String(a.publishedAt || ""));
  const latest = [...applicable].sort(latestFirst)[0];
  const latestUnresolved = unresolved.sort(latestFirst)[0];
  const latestParsedEvent = cached.filter((event) => event.action !== "resume").map((event) => event.publishedAt).filter(Boolean).sort().at(-1) || null;
  const activePublishedAt = state?.event?.publishedAt;
  const pending = latestUnresolved && (!latestUnresolved.publishedAt || !activePublishedAt || latestUnresolved.publishedAt >= activePublishedAt);
  recordTimelineHealth(context, adapter.id, fund.code, latest?.publishedAt || null, latestParsedEvent, options.indexChecked !== false, Boolean(pending || conflict));

  if (conflict) {
    if (context.noticeHealth) context.noticeHealth.conflicts += 1;
    context.warnings.push(`${fund.code} ${adapter.id} events: ${conflict}`);
  }
  if (pending) {
    context.warnings.push(`${fund.code} ${adapter.id} events: latest relevant notice ${latestUnresolved.publishedAt || latestUnresolved.url} was not safely parsed`);
  }
  if (pending || conflict || state?.status === "unknown" || options.indexChecked === false) {
    const source = pending ? latestUnresolved : latest;
    const url = source?.url || state?.event?.sourceUrl || adapter.salesUrl(fund);
    return { fundCode: fund.code, fundName: fund.name, manager: fund.manager, index: fund.index || "nasdaq100",
      strategy: fund.strategy || "unknown", currency: fund.currency || "CNY", shareClass: fund.shareClass || "",
      channel: state?.event?.channel || { kind: "direct", access: "all" }, status: "unknown", limitAmount: null,
      observedAt: context.observedAt, salesUrl: adapter.salesUrl(fund),
      source: url ? { url, pageUrl: source?.pageUrl, kind: "notice-pending", adapter: adapter.id } : null,
      reliability: { grade: "D", reason: "current official notice policy could not be verified" } };
  }
  if (!state) return null;
  const event = state.event;
  return { fundCode: fund.code, fundName: fund.name, manager: fund.manager, index: fund.index || "nasdaq100", strategy: fund.strategy || "unknown",
    currency: event.currency, shareClass: fund.shareClass || "", channel: event.channel, status: state.status, limitAmount: state.limitAmount,
    accountBasis: "single-fund-account-daily-cumulative", observedAt: context.observedAt, effectiveDate: state.since || event.effectiveAt,
    salesUrl: adapter.salesUrl(fund), source: { url: event.sourceUrl, pageUrl: event.sourcePageUrl || undefined, kind: "notice", adapter: adapter.id },
    reliability: { grade: "B", reason: "official notice event timeline; actual logged-in transaction was not tested" }, notes: [] };
}

export { emptyNoticeHealth, eventKey, mergeEventCache, readEventCache, readProcessedSources, recordTimelineHealth, reduceLimitEvents, updateNoticeTimeline, validateEvent };
