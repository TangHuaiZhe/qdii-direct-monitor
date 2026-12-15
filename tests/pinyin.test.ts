"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { buildSearchText, pinyinForms } = require("../src/pinyin");

const config = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "config", "funds.example.json"), "utf8"));

test("pinyin search dictionary covers every configured fund name and manager", () => {
  for (const fund of config.funds) {
    const [full] = pinyinForms(fund.name);
    assert.doesNotMatch(full, /[\u3400-\u9fff]/, fund.code);
    const [manager] = pinyinForms(fund.manager);
    assert.doesNotMatch(manager, /[\u3400-\u9fff]/, fund.manager);
  }
});

test("search text exposes full pinyin and initials for fund names", () => {
  const text = buildSearchText("建信纳斯达克100指数（QDII）A美元现汇", "建信基金", "012751");
  assert.match(text, /jianxin/);
  assert.match(text, /jxnsdk/);
  assert.match(text, /012751/);
});
