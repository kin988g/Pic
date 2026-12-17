import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveRule } from "./rules.js";
const p = {
  files: [{ name: "BL-1001.JPG" }, { name: "Detail.jpg" }],
  data: { 分类: "积木" },
};
const presets = [
  { name: "主图版", settings: { scale: 70 } },
  { name: "详情版", settings: { scale: 50 } },
];
const rule = (kind, value = "", name = "主图版") => ({
  kind,
  value,
  name,
  field: "分类",
});
const resolve = (rules, i = 0) => resolveRule(rules, presets, p, i);
test("主副图分流、从 1 开始编号、文件名忽略大小写、商品字段精确匹配", () => {
  assert.equal(resolve([rule("main")]), presets[0]);
  assert.equal(resolve([rule("main")], 1), null);
  assert.equal(resolve([rule("secondary")], 1), presets[0]);
  assert.equal(resolve([rule("secondary")]), null);
  assert.equal(resolve([rule("index", "2")], 1), presets[0]);
  assert.equal(resolve([rule("index", "0")]), null);
  assert.equal(resolve([rule("filename", "detail")], 1), presets[0]);
  assert.equal(resolve([rule("filename", "")], 1), null);
  assert.equal(resolve([rule("field", "积木")]), presets[0]);
  assert.equal(resolve([rule("field", "积")]), null);
});
test("按优先级跳过缺失预设、禁用和无效条件", () => {
  assert.equal(
    resolve([
      rule("main", "", "missing"),
      { ...rule("main"), disabled: true },
      null,
      rule("index", "1", "详情版"),
      rule("main"),
    ]),
    presets[1],
  );
});
test("多条件组合的 AND / OR 与缺列保护", () => {
  const p = {
    data: { 分类: "轮胎" },
    files: [{ name: "1.jpg" }, { name: "2.jpg" }],
  };
  const preset = { name: "轮胎主图" };
  const rule = {
    name: preset.name,
    kind: "main",
    parts: [{ kind: "field", field: "分类", value: "轮胎" }],
  };
  assert.equal(resolveRule([rule], [preset], p, 0), preset);
  assert.equal(resolveRule([rule], [preset], p, 1), null);
  assert.equal(resolveRule([{ ...rule, join: "any" }], [preset], p, 1), preset);
  assert.equal(resolveRule([rule], [preset], { ...p, data: {} }, 0), null);
});
