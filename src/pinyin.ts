"use strict";

// Minimal syllable table covering characters that appear in configured QDII fund and manager names.
// Unknown characters fall back to themselves, so search still works without an entry.
const PINYIN = {
  嘉: "jia", 实: "shi", 纳: "na", 斯: "si", 达: "da", 克: "ke", 发: "fa", 起: "qi",
  联: "lian", 接: "jie", 人: "ren", 民: "min", 币: "bi", 基: "ji", 金: "jin",
  易: "yi", 方: "fang", 汇: "hui", 添: "tian", 富: "fu", 式: "shi", 博: "bo",
  时: "shi", 招: "zhao", 商: "shang", 广: "guang", 华: "hua", 安: "an", 大: "da",
  成: "cheng", 南: "nan", 指: "zhi", 数: "shu", 国: "guo", 泰: "tai", 宝: "bao",
  盈: "ying", 柏: "bai", 瑞: "rui", 建: "jian", 信: "xin", 摩: "mo", 根: "gen",
  万: "wan", 家: "jia", 天: "tian", 弘: "hong", 美: "mei", 元: "yuan", 景: "jing",
  顺: "shun", 长: "chang", 城: "cheng", 科: "ke", 技: "ji", 全: "quan", 球: "qiu",
  移: "yi", 动: "dong", 互: "hu", 混: "hun", 合: "he", 夏: "xia", 先: "xian",
  锋: "feng", 标: "biao", 普: "pu", 现: "xian", 钞: "chao"
};

function compact(value: unknown): string {
  return String(value || "").toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]+/g, "");
}

function pinyinForms(value: unknown): [string, string] {
  let full = "";
  let initials = "";
  for (const character of compact(value)) {
    const syllable = (PINYIN as Record<string, string>)[character];
    full += syllable || character;
    initials += syllable ? syllable[0] : character;
  }
  return [full, initials];
}

function buildSearchText(...values: unknown[]): string {
  const source = values.map((value) => String(value || "").toLowerCase()).join(" ");
  const aliases = values.flatMap(pinyinForms);
  return [source, compact(source), ...aliases].join(" ");
}

module.exports = { buildSearchText, pinyinForms };
