"use strict";

import type { NoticeHealth, Observation, SnapshotChange } from "./types";

/** 审计只读已发布的 latest.json 和一次独立重抓的结果，不写任何生产数据。 */

type Severity = "high" | "medium" | "info";

type Verdict = "matched" | "changed" | "changed-date" | "unverified" | "recovered" | "missing";

interface RowFacts {
  status: string;
  limitAmount: number | null;
  currency: string;
  effectiveDate: string | null;
  grade: string;
  observedAt: string;
  carriedForward?: boolean;
  sourceKind: string | null;
  sourceUrl: string | null;
  reason: string;
}

interface AuditFinding {
  severity: Severity;
  category: "official-change" | "parse-failure" | "source-unavailable" | "stale-notice" | "coverage-gap" | "recovered" | "duplicate-row";
  fundCode: string;
  shareClass: string;
  channel: string;
  verdict: Verdict;
  title: string;
  detail: string;
  published: RowFacts | null;
  fresh: RowFacts | null;
}

interface FundVerdict {
  fundCode: string;
  fundName: string;
  shareClass: string;
  manager: string;
  currency: string;
  direct: Verdict | "absent";
  agency: Verdict | "absent";
  directAmount: number | null;
  publishedDirectAmount: number | null;
}

interface SpotCheck {
  fundCode: string;
  fundName: string;
  shareClass: string;
  channel: string;
  status: string;
  amount: number | null;
  currency: string;
  effectiveDate: string | null;
  grade: string;
  sourceUrl: string;
  pageUrl: string | null;
}

interface AuditReport {
  generatedAt: string;
  freshObservedAt: string;
  publishedObservedAt: string | null;
  publishedSource: string | null;
  counts: {
    rows: number;
    matched: number;
    changed: number;
    unverified: number;
    missing: number;
    recovered: number;
    staleNoticeTimelines: number;
    networkDegradedFunds: number;
    duplicateRows: number;
  };
  findings: AuditFinding[];
  funds: FundVerdict[];
  spotcheck: SpotCheck[];
  changes: SnapshotChange[];
  health: string | null;
}

const NETWORK_PATTERN = /(ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNRESET|socket hang up|fetch failed|timed out|HTTP 5\d\d)/i;

function factsOf(row: Observation | undefined | null): RowFacts | null {
  if (!row) return null;
  return {
    status: row.status,
    limitAmount: row.limitAmount ?? null,
    currency: row.currency || "CNY",
    effectiveDate: row.effectiveDate ?? null,
    grade: row.reliability?.grade || "D",
    observedAt: row.observedAt,
    carriedForward: row.carriedForward === true,
    sourceKind: row.source?.kind || null,
    sourceUrl: row.source?.url || null,
    reason: row.reliability?.reason || ""
  };
}

function trusted(facts: RowFacts | null): boolean {
  return Boolean(facts && facts.grade !== "D" && facts.status !== "unknown");
}

function channelLabel(row: Observation): string {
  return row.channel.kind === "direct" ? `direct/${row.channel.access}` : `agency/${row.channel.name || row.channel.access}`;
}

function keyOf(row: Observation): string {
  return row.key;
}

/** 网络类告警按基金代码归类，用来区分“规则坏了”和“这次没抓到”。
 *  费率、持仓的抓取失败与额度口径无关，不能用来解释额度重抓失败。 */
function networkDegradedFunds(warnings: string[]): Set<string> {
  const codes = new Set<string>();
  for (const warning of warnings) {
    const text = String(warning);
    const match = text.match(/^(\d{6})\b/);
    if (!match) continue;
    if (/^\d{6}\s+(fees|holdings)\b/.test(text)) continue;
    if (NETWORK_PATTERN.test(text)) codes.add(match[1]);
  }
  return codes;
}

function compareRow(published: RowFacts | null, fresh: RowFacts | null): Verdict {
  if (!published) return fresh ? "recovered" : "missing";
  if (!fresh) return "missing";
  if (!trusted(fresh)) return "unverified";
  if (!trusted(published)) return "recovered";
  if (published.status !== fresh.status) return "changed";
  if ((published.limitAmount ?? null) !== (fresh.limitAmount ?? null)) return "changed";
  if ((published.effectiveDate ?? null) !== (fresh.effectiveDate ?? null)) return "changed-date";
  return "matched";
}

function unitLabel(currency: string | null | undefined): string {
  return (currency || "CNY") === "USD" ? "美元" : "元";
}

function amountText(facts: RowFacts | null): string {
  if (!facts) return "—";
  if (facts.limitAmount == null) return facts.status;
  return `${facts.limitAmount} ${unitLabel(facts.currency)}`;
}

function buildFindings(options: {
  published: Observation[];
  fresh: Observation[];
  networkFunds: Set<string>;
}): { findings: AuditFinding[]; verdicts: Map<string, Verdict>; funds: FundVerdict[] } {
  const { published, fresh, networkFunds } = options;
  const freshByKey = new Map(fresh.map((row) => [keyOf(row), row]));
  const publishedByKey = new Map(published.map((row) => [keyOf(row), row]));
  const findings: AuditFinding[] = [];
  const verdicts = new Map<string, Verdict>();

  for (const row of published) {
    const before = factsOf(row);
    const afterRow = freshByKey.get(keyOf(row));
    const after = factsOf(afterRow);
    const verdict = compareRow(before, after);
    verdicts.set(keyOf(row), verdict);
    if (verdict === "matched") continue;

    const channel = channelLabel(row);
    const base = {
      fundCode: row.fundCode,
      shareClass: row.shareClass,
      channel,
      verdict,
      published: before,
      fresh: after
    };
    const network = NETWORK_PATTERN.test(after?.reason || "") || networkFunds.has(row.fundCode);

    if (verdict === "unverified") {
      if (row.channel.kind === "direct" && network) continue;
      findings.push({
        ...base,
        severity: "high",
        category: "parse-failure",
        title: `${row.fundName} 直销额度重抓失败`,
        detail: `已发布 ${amountText(before)}（${before?.grade} 级，${before?.effectiveDate || "无生效日"}），本次独立重抓未得到可信额度（${after?.grade} 级：${after?.reason || "无原因"}）。若是公告结构变化，需要修解析规则并补 fixture。`
      });
      continue;
    }
    if (verdict === "missing") {
      findings.push({
        ...base,
        severity: row.channel.kind === "direct" ? "high" : "medium",
        category: "coverage-gap",
        title: `${row.fundName} ${channel} 本次没有产出 observation`,
        detail: `已发布 ${amountText(before)}，本次重抓没有对应行；检查 adapter 是否漏掉该渠道或该份额。`
      });
      continue;
    }
    if (verdict === "changed" || verdict === "changed-date") {
      findings.push({
        ...base,
        severity: "info",
        category: "official-change",
        title: `${row.fundName} ${channel} 额度与已发布值不同`,
        detail: `已发布 ${amountText(before)}（生效 ${before?.effectiveDate || "—"}），本次重抓 ${amountText(after)}（生效 ${after?.effectiveDate || "—"}）。需核对官方公告确认是新调整还是解析错位。`
      });
      continue;
    }
    if (verdict === "recovered") {
      findings.push({
        ...base,
        severity: "info",
        category: "recovered",
        title: `${row.fundName} ${channel} 从不可用恢复为可信值`,
        detail: `已发布 ${amountText(before)}（${before?.grade} 级），本次重抓 ${amountText(after)}（${after?.grade} 级）。`
      });
    }
  }

  for (const row of fresh) {
    if (publishedByKey.has(keyOf(row))) continue;
    const after = factsOf(row);
    if (!trusted(after)) continue;
    if (row.channel.kind !== "direct") continue;
    findings.push({
      fundCode: row.fundCode,
      shareClass: row.shareClass,
      channel: channelLabel(row),
      verdict: "recovered",
      severity: "medium",
      category: "coverage-gap",
      title: `${row.fundName} 直销渠道在线上快照中缺失`,
      detail: `本次重抓得到 ${amountText(after)}（${after?.grade} 级），但线上快照没有这条 observation。`,
      published: null,
      fresh: after
    });
  }

  const funds = buildFundVerdicts(published, fresh, verdicts);
  return { findings, verdicts, funds };
}

function buildFundVerdicts(published: Observation[], fresh: Observation[], verdicts: Map<string, Verdict>): FundVerdict[] {
  const byFund = new Map<string, FundVerdict>();
  const order: string[] = [];
  for (const row of [...published, ...fresh]) {
    const key = `${row.fundCode}|${row.shareClass}`;
    if (!byFund.has(key)) {
      byFund.set(key, {
        fundCode: row.fundCode,
        fundName: row.fundName,
        shareClass: row.shareClass,
        manager: row.manager,
        currency: row.currency || "CNY",
        direct: "absent",
        agency: "absent",
        directAmount: null,
        publishedDirectAmount: null
      });
      order.push(key);
    }
    const verdict = verdicts.get(row.key) || (row.reliability?.grade === "D" ? "unverified" : "matched");
    const entry = byFund.get(key)!;
    if (row.channel.kind === "direct") {
      if (entry.direct === "absent" || verdict !== "matched") entry.direct = verdict;
      if (trusted(factsOf(row))) entry.directAmount = row.limitAmount ?? null;
    } else if (entry.agency === "absent" || verdict !== "matched") {
      entry.agency = verdict;
    }
  }
  for (const row of published) {
    if (row.channel.kind !== "direct") continue;
    const entry = byFund.get(`${row.fundCode}|${row.shareClass}`);
    if (entry) entry.publishedDirectAmount = row.limitAmount ?? null;
  }
  return order.map((key) => byFund.get(key)!).sort((a, b) => a.fundCode.localeCompare(b.fundCode));
}

function severityRank(severity: Severity): number {
  return severity === "high" ? 0 : severity === "medium" ? 1 : 2;
}

/** 用日期做种子稳定抽样：同一个日期每天抽到同一批，便于对比前后结论。 */
function pickSpotcheck(rows: Observation[], seed: string, limit: number): SpotCheck[] {
  const candidates = rows.filter((row) => row.channel.kind === "direct" && row.source?.url && trusted(factsOf(row)));
  const scored = candidates.map((row) => {
    const text = `${seed}|${row.fundCode}|${row.shareClass}|${row.channel.access}`;
    let hash = 0;
    for (let index = 0; index < text.length; index += 1) hash = (hash * 31 + text.charCodeAt(index)) % 1000003;
    return { row, hash };
  });
  // 口径错位的风险几乎都落在带金额的行上：暂停行只验“是否该暂停”，带金额行才验“这个数字归属哪个渠道”。
  // 因此先按配额抽带金额的行，再用其余行补足，避免整天抽到四只暂停基金而错过金额错位。
  const byHash = (a: { row: Observation; hash: number }, b: { row: Observation; hash: number }) =>
    a.hash - b.hash || a.row.fundCode.localeCompare(b.row.fundCode);
  const total = Math.max(0, limit);
  const withAmount = scored.filter((item) => Number.isFinite(item.row.limitAmount) && (item.row.limitAmount as number) > 0).sort(byHash);
  const withoutAmount = scored.filter((item) => !(Number.isFinite(item.row.limitAmount) && (item.row.limitAmount as number) > 0)).sort(byHash);
  const amountQuota = Math.min(withAmount.length, Math.ceil(total * 0.6));
  const picked = withAmount.slice(0, amountQuota);
  const rest = [...withoutAmount, ...withAmount.slice(amountQuota)].sort(byHash);
  picked.push(...rest.slice(0, total - picked.length));
  return picked.sort(byHash).map(({ row }) => ({
    fundCode: row.fundCode,
    fundName: row.fundName,
    shareClass: row.shareClass,
    channel: channelLabel(row),
    status: row.status,
    amount: row.limitAmount ?? null,
    currency: row.currency || "CNY",
    effectiveDate: row.effectiveDate ?? null,
    grade: row.reliability?.grade || "D",
    sourceUrl: row.source!.url!,
    pageUrl: row.source?.pageUrl || null
  }));
}

// The published snapshot must hold exactly one row per observation key. When two rows share a
// key the fund detail page renders the same sales channel twice, so a duplicate is a
// high-severity data error even if every amount still matches the official source.
function duplicateRowFindings(published: Observation[]): AuditFinding[] {
  const seen = new Map<string, number>();
  const findings: AuditFinding[] = [];
  for (const row of published) {
    const count = (seen.get(row.key) || 0) + 1;
    seen.set(row.key, count);
    if (count < 2) continue;
    findings.push({
      severity: "high",
      category: "duplicate-row",
      fundCode: row.fundCode,
      shareClass: row.shareClass || "",
      channel: channelLabel(row),
      verdict: "unverified",
      title: `${row.fundCode} 线上快照里同一渠道出现 ${count} 行`,
      detail: `key ${row.key} 在已发布快照里重复 ${count} 次（最新一条 observedAt ${row.observedAt}，沿用标记 ${row.carriedForward === true ? "是" : "否"}）。发布端应按 key 去重，否则详情页会把同一渠道渲染成多条直销记录。历史快照里的重复行需要重新发布一份干净快照才会消失。`,
      published: factsOf(row),
      fresh: null
    });
  }
  return findings;
}

function buildAuditReport(options: {
  published: { observedAt?: string; rows?: Observation[]; health?: { status?: string } } | null;
  fresh: { observedAt: string; rows: Observation[]; health?: { status?: string } };
  warnings: string[];
  changes?: SnapshotChange[];
  noticeHealth?: NoticeHealth | null;
  generatedAt?: string;
  spotcheckCount?: number;
  publishedSource?: string | null;
}): AuditReport {
  const publishedRows = Array.isArray(options.published?.rows) ? options.published!.rows : [];
  const freshRows = options.fresh.rows || [];
  const networkFunds = networkDegradedFunds(options.warnings || []);
  const { findings, funds } = buildFindings({ published: publishedRows, fresh: freshRows, networkFunds });

  const staleTimelines: string[] = [];
  for (const timeline of options.noticeHealth?.timelines || []) {
    if (timeline.status === "current") continue;
    const network = networkFunds.has(timeline.fundCode);
    staleTimelines.push(timeline.fundCode);
    if (timeline.status === "unavailable" && network) continue;
    findings.push({
      severity: timeline.status === "stale" ? "high" : "medium",
      category: "stale-notice",
      fundCode: timeline.fundCode,
      shareClass: "",
      channel: "notice",
      verdict: "unverified",
      title: `${timeline.adapter} ${timeline.fundCode} 公告时间线不是最新`,
      detail: `状态 ${timeline.status}：最新相关公告 ${timeline.latestRelevantNotice || "无"}，已解析事件 ${timeline.latestParsedEvent || "无"}。最新公告没被安全解析时，额度会停在旧值。`,
      published: null,
      fresh: null
    });
  }

  const duplicateFindings = duplicateRowFindings(publishedRows);
  findings.push(...duplicateFindings);

  findings.sort((a, b) => severityRank(a.severity) - severityRank(b.severity) || a.fundCode.localeCompare(b.fundCode) || a.channel.localeCompare(b.channel));

  const generatedAt = options.generatedAt || new Date().toISOString();
  const count = (verdict: Verdict) => findings.filter((finding) => finding.verdict === verdict).length;
  return {
    generatedAt,
    freshObservedAt: options.fresh.observedAt,
    publishedObservedAt: options.published?.observedAt || null,
    publishedSource: options.publishedSource ?? null,
    counts: {
      rows: freshlyCountableRows(freshRows),
      matched: funds.filter((fund) => fund.direct === "matched" || fund.agency === "matched").length,
      changed: count("changed") + count("changed-date"),
      unverified: findings.filter((finding) => finding.verdict === "unverified" && finding.category !== "duplicate-row").length,
      missing: count("missing"),
      recovered: count("recovered"),
      staleNoticeTimelines: staleTimelines.length,
      networkDegradedFunds: networkFunds.size,
      duplicateRows: duplicateFindings.length
    },
    findings,
    funds,
    spotcheck: pickSpotcheck(freshRows, generatedAt.slice(0, 10), options.spotcheckCount ?? 5),
    changes: options.changes || [],
    health: options.fresh.health?.status || null
  };
}

function freshlyCountableRows(rows: Observation[]): number {
  return rows.filter((row) => row.carriedForward !== true).length;
}

function formatAuditMarkdown(report: AuditReport): string {
  const lines: string[] = [];
  const { counts } = report;
  lines.push(`# 数据自检报告 ${report.generatedAt.slice(0, 10)}`);
  lines.push("");
  lines.push(`- 重抓时间：${report.freshObservedAt}`);
  lines.push(`- 线上快照：${report.publishedObservedAt || "缺失"}${report.publishedSource ? `（${report.publishedSource}）` : ""}`);
  lines.push(`- 结论：${counts.unverified + counts.missing + counts.duplicateRows === 0 ? "无高危差异" : `高危差异 ${counts.unverified + counts.missing + counts.duplicateRows} 条`}`);
  lines.push(`- 行数：${counts.rows}｜重复行 ${counts.duplicateRows}｜额度变化 ${counts.changed}｜重抓失败 ${counts.unverified}｜缺失 ${counts.missing}｜恢复 ${counts.recovered}｜公告时间线异常 ${counts.staleNoticeTimelines}｜网络降级基金 ${counts.networkDegradedFunds}`);
  lines.push("");

  const high = report.findings.filter((finding) => finding.severity === "high");
  const medium = report.findings.filter((finding) => finding.severity === "medium");
  const info = report.findings.filter((finding) => finding.severity === "info");

  const section = (title: string, items: AuditFinding[]) => {
    if (!items.length) return;
    lines.push(`## ${title}`);
    lines.push("");
    for (const item of items) {
      lines.push(`- **${item.fundCode} ${item.title}**（${item.channel}，${item.verdict}）`);
      lines.push(`  ${item.detail}`);
    }
    lines.push("");
  };
  section("高危：规则或覆盖问题", high);
  section("中等：需要核对", medium);
  section("提示：与已发布值不同", info);

  if (report.spotcheck.length) {
    lines.push("## 证据抽检（必须读原文核对，不能只看两次结果是否一致）");
    lines.push("");
    for (const item of report.spotcheck) {
      lines.push(`- **${item.fundCode} ${item.shareClass} ${item.channel}**：标称 ${item.amount == null ? item.status : `${item.amount} ${unitLabel(item.currency)}`}，生效 ${item.effectiveDate || "—"}，证据 ${item.sourceUrl}`);
      if (item.pageUrl) lines.push(`  公告页：${item.pageUrl}`);
    }
    lines.push("");
    lines.push("核对要求：原文里该金额必须出现在明确指向直销（或明确的全渠道）的语句中，且生效日与记录一致；出现在代销语句、表格数字、或别的份额类别下的，说明口径错位。");
    lines.push("");
  }

  lines.push("## 逐只基金");
  lines.push("");
  lines.push("| 代码 | 份额 | 直销 | 已发布直销额度 | 本次重抓 | 代销 |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const fund of report.funds) {
    lines.push(`| ${fund.fundCode} | ${fund.shareClass || "-"} | ${fund.direct} | ${fund.publishedDirectAmount == null ? "—" : `${fund.publishedDirectAmount} ${unitLabel(fund.currency)}`} | ${fund.directAmount == null ? "—" : `${fund.directAmount} ${unitLabel(fund.currency)}`} | ${fund.agency} |`);
  }
  lines.push("");
  if (report.changes.length) {
    lines.push("## 本次重抓检测到的变化");
    lines.push("");
    for (const change of report.changes.slice(0, 20)) {
      lines.push(`- ${change.type}：${change.key}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

export { buildAuditReport, formatAuditMarkdown, networkDegradedFunds };
export type { AuditFinding, AuditReport, FundVerdict, Verdict };