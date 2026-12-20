#!/usr/bin/env node
/**
 * 判断 refresh-if-stale 是否需要手动派发 pages.yml。
 *
 * 背景：pages.yml 的定时批次会被 GitHub 丢弃，需要一个兜底。兜底判据必须是
 * 「今天的工作时段（北京时间 09:00 起）内有没有发布过」，而不是「北京时间今天
 * 有没有发布过」——后者会把凌晨 01:55 这种前一日晚间批次产生的快照算成今天的
 * 发布，于是白天每小时检查全部跳过，整天不更新。
 *
 * 纯 JS、零依赖，供 GitHub Actions 直接 `node scripts/stale-check.mjs` 调用，
 * 同时导出 decideRefresh 给 tests/stale-check.test.ts 使用。
 */
const BEIJING_OFFSET_MINUTES = 480;

function beijingParts(date) {
  const shifted = new Date(date.getTime() + BEIJING_OFFSET_MINUTES * 60 * 1000);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    weekday: shifted.getUTCDay() === 0 ? 7 : shifted.getUTCDay(),
  };
}

function beijingEpoch(parts, hour) {
  return Date.UTC(parts.year, parts.month - 1, parts.day, hour, 0, 0) - BEIJING_OFFSET_MINUTES * 60 * 1000;
}

/**
 * @param {{publishedAt?: string|null, now?: Date}} input
 * @returns {{refresh: boolean, reason: string}}
 */
export function decideRefresh({ publishedAt, now = new Date() }) {
  const current = beijingParts(now);
  if (current.weekday > 5) {
    return { refresh: false, reason: `weekend (Beijing weekday ${current.weekday}); nothing to do` };
  }
  if (current.hour < 9 || current.hour > 20) {
    return { refresh: false, reason: `outside the working-hour window (Beijing ${current.hour}:00)` };
  }

  const published = publishedAt ? new Date(publishedAt) : null;
  if (!published || Number.isNaN(published.getTime())) {
    return { refresh: true, reason: "published snapshot has no valid observedAt" };
  }
  if (published.getTime() > now.getTime() + 60 * 60 * 1000) {
    return { refresh: true, reason: `published observedAt=${publishedAt} is in the future; treat as invalid` };
  }

  const todayWindowStart = beijingEpoch(current, 9);
  if (published.getTime() < todayWindowStart) {
    return {
      refresh: true,
      reason: `published observedAt=${publishedAt} predates today's 09:00 Beijing window; dispatching`,
    };
  }
  return { refresh: false, reason: `published observedAt=${publishedAt} is from today's window; no refresh needed` };
}

function argValue(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

if (process.argv[1] && process.argv[1].endsWith("stale-check.mjs")) {
  const publishedAt = argValue(process.argv, "--published");
  const nowArg = argValue(process.argv, "--now");
  const now = nowArg ? new Date(nowArg) : new Date();
  const decision = decideRefresh({ publishedAt: publishedAt || null, now });
  process.stdout.write(`${decision.refresh ? "decision=refresh" : "decision=skip"} # ${decision.reason}\n`);
}
