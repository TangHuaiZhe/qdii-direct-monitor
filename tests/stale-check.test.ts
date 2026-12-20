import test from "node:test";
import assert from "node:assert/strict";
// @ts-ignore - plain JS helper shared with the GitHub Actions workflow
import { decideRefresh } from "../scripts/stale-check.mjs";

const beijing = (iso) => new Date(iso);

test("stale-check: 周末不动作", () => {
  const decision = decideRefresh({ publishedAt: "2026-12-18T17:55:55Z", now: beijing("2026-12-20T10:00:00+08:00") });
  assert.equal(decision.refresh, false);
});

test("stale-check: 工作时段外不动作", () => {
  assert.equal(decideRefresh({ publishedAt: "2026-12-18T17:55:55Z", now: beijing("2026-12-21T08:30:00+08:00") }).refresh, false);
  assert.equal(decideRefresh({ publishedAt: "2026-12-18T17:55:55Z", now: beijing("2026-12-21T21:30:00+08:00") }).refresh, false);
});

test("stale-check: 凌晨 01:55 的快照不能算作当天工作时段已发布", () => {
  // 晚间批次常延迟到次日 01:55 才落地；周一 14:00 检查必须补派发
  const decision = decideRefresh({ publishedAt: "2026-12-20T17:55:55Z", now: beijing("2026-12-21T14:00:00+08:00") });
  assert.equal(decision.refresh, true);
});

test("stale-check: 当天 09:00 之后发布过就不再派发", () => {
  const decision = decideRefresh({ publishedAt: "2026-12-21T09:12:00+08:00", now: beijing("2026-12-21T14:00:00+08:00") });
  assert.equal(decision.refresh, false);
});

test("stale-check: 周一早上沿用上周快照必须补派发", () => {
  const decision = decideRefresh({ publishedAt: "2026-12-18T17:55:55Z", now: beijing("2026-12-21T09:20:00+08:00") });
  assert.equal(decision.refresh, true);
});

test("stale-check: observedAt 缺失或非法视为需要派发", () => {
  assert.equal(decideRefresh({ publishedAt: null, now: beijing("2026-12-21T10:00:00+08:00") }).refresh, true);
  assert.equal(decideRefresh({ publishedAt: "not-a-date", now: beijing("2026-12-21T10:00:00+08:00") }).refresh, true);
});
