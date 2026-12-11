#!/usr/bin/env node
"use strict";

/**
 * 数据自检：把官方源独立重抓一遍，和线上已发布的 latest.json 逐条对比。
 * 只在临时目录里跑完整采集，不写 data/latest.json、不改 site/。
 * 用法：npm run audit [-- --json] [-- --local]
 *   --local  改为和本地 data/latest.json 比对（默认对比线上 Pages 快照）
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { run } = require("../src/collector");
const { buildAuditReport, formatAuditMarkdown } = require("../src/audit");

const root = process.cwd();
const configPath = path.join(root, "config", "funds.example.json");
const PUBLISHED_URL = process.env.AUDIT_PUBLISHED_URL || "https://tanghuaizhe.github.io/qdii-direct-monitor/latest.json";

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

async function loadPublished(localOnly) {
  const local = () => readJson(path.join(root, "data", "latest.json"));
  if (localOnly) return { snapshot: local(), source: "local data/latest.json" };
  try {
    const response = await fetch(`${PUBLISHED_URL}?t=${Date.now()}`, { headers: { "cache-control": "no-cache" }, signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return { snapshot: await response.json(), source: PUBLISHED_URL };
  } catch (error) {
    const snapshot = local();
    return { snapshot, source: snapshot ? `local data/latest.json（线上取不到：${error.message}）` : null };
  }
}

async function main() {
  const jsonOnly = process.argv.slice(2).includes("--json");
  const localOnly = process.argv.slice(2).includes("--local");
  const config = readJson(configPath);
  if (!config) throw new Error(`missing config: ${configPath}`);

  const { snapshot: published, source: publishedSource } = await loadPublished(localOnly);
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "qdii-audit-"));
  const eventsDir = path.join(root, "data", "events");
  if (fs.existsSync(eventsDir)) fs.cpSync(eventsDir, path.join(workspace, "events"), { recursive: true });
  const stateFile = path.join(root, "data", "state.json");
  if (fs.existsSync(stateFile)) fs.copyFileSync(stateFile, path.join(workspace, "state.json"));

  const auditConfig = { ...config, outputDir: workspace, notifications: {} };
  let result;
  try {
    result = await run(auditConfig, { baseDir: root, save: true });
  } finally {
    // 采集过程中的临时产物保留在 workspace，报告写完后统一清理。
  }
  const fresh = readJson(path.join(workspace, "latest.json"));
  if (!fresh) throw new Error("audit collection produced no snapshot");

  const report = buildAuditReport({
    published,
    fresh,
    warnings: result.warnings || [],
    changes: result.changes || [],
    noticeHealth: result.noticeHealth || null,
    publishedSource
  });

  const auditDir = path.join(root, "data", "audit");
  fs.mkdirSync(auditDir, { recursive: true });
  const stamp = report.generatedAt.slice(0, 10);
  fs.writeFileSync(path.join(auditDir, `${stamp}.json`), `${JSON.stringify(report, null, 2)}\n`);
  fs.writeFileSync(path.join(auditDir, `${stamp}.md`), `${formatAuditMarkdown(report)}\n`);
  fs.rmSync(workspace, { recursive: true, force: true });

  if (jsonOnly) {
    console.log(JSON.stringify({ report: path.join(auditDir, `${stamp}.json`), markdown: path.join(auditDir, `${stamp}.md`), counts: report.counts }, null, 2));
    return;
  }
  console.log(formatAuditMarkdown(report));
  console.log(`\n报告已写入 data/audit/${stamp}.md（JSON 同名）。`);
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});