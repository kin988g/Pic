import test from "node:test";
import assert from "node:assert/strict";
import { parsePresets } from "./presets.js";

test("保留文字模板和图层坐标", () => {
  const presets = [{ name: "主图", settings: { title: "{SKU}", drag: { text: [0.5, 0.5] } } }];
  assert.deepEqual(parsePresets(JSON.stringify({ version: 1, presets })), presets);
});

test("拒绝错误版本、重复名称、非法键和损坏的数据", () => {
  const entry = { name: "主图", settings: {} };
  for (const presets of [[entry, entry], [null], [{}], [{ name: "  ", settings: {} }], [entry, { ...entry, settings: [] }]])
    assert.throws(() => parsePresets(JSON.stringify({ version: 1, presets })));
  assert.throws(() => parsePresets('{"version":2,"presets":[]}'));
  assert.throws(() => parsePresets('{"version":1,"presets":[],"__proto__":{}}'));
});
