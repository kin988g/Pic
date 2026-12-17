import test from "node:test";
import assert from "node:assert/strict";
import { inspect } from "./quality.js";

function run(settings = {}, boxes = {}) {
  const data = { SKU: "001", 颜色: " ", 价格: 0 };
  const ctx = {
    save() {
      this.last = this.font;
    },
    restore() {
      this.font = this.last;
    },
    measureText(str) {
      return { width: str.length * 20 };
    },
  };
  const result = inspect({
    p: { data },
    i: 0,
    d: { pattern: "{SKU}_{序号}", font: 5, ...settings },
    boxes,
    canvas: { width: 100, height: 100, getContext: () => ctx },
    expand: (s) =>
      s.replace(/\{([^{}]+)\}/g, (_, k) =>
        k === "序号" ? "01" : (data[k] ?? ""),
      ),
  });
  assert.equal(ctx.font, undefined);
  return result;
}
test("检查字段时保留零值和内部序号，去重且区分缺列与空值", () => {
  assert.deepEqual(run({ title: "{价格}" }), []);
  const warnings = run({ title: "{中文}{中文}{颜色}", pattern: "{名称}" });
  assert.equal(warnings.length, 4);
  assert.match(warnings.join(), /字段「颜色」为空/);
  assert.match(warnings.join(), /缺少 Excel 字段「中文」/);
});
test("主图与图层裁切、换行检查忽略已关闭的操作和隐藏图层", () => {
  const settings = {
    title: "长文字测试标题",
    layers: [
      { visible: false, type: "text", text: "{缺列}" },
      { visible: true, type: "text", font: 0.05, text: "{SKU}" },
    ],
  };
  const boxes = {
    subject: [0, 0, 100, 100],
    logo: [0, -5, 15, 15],
    extra1: [80, 0, 30, 10],
  };
  const warnings = run(settings, boxes);
  assert.equal(warnings.length, 2);
  assert.ok(warnings.every((w) => w.includes("裁切")));
  assert.match(run({ title: "换行".repeat(10) }).join(), /自动缩小/);
  assert.deepEqual(run({ ...settings, workflow: ["subject"] }, boxes), []);
});
test("识别文字仅对启用且指定替换内容的项进行校验", () => {
  const row = { enabled: true, x: 0, y: 0, w: 0.25, h: 0.1 };
  assert.equal(
    run({
      ocr: [
        row,
        { ...row, text: "{SKU}" },
        { ...row, enabled: false, text: "{缺列}" },
      ],
    }).length,
    1,
  );
});
test("参数表图层检查越界、缺列及空值隐藏状态", () => {
  const outOfBounds = run(
    {
      layers: [
        {
          type: "table",
          rows: "SKU | {SKU}\nColor | {颜色}\nMaterial | {材质}",
          hideEmpty: true,
        },
      ],
    },
    { extra0: [10, 80, 95, 30] },
  );
  assert.match(outOfBounds.join(), /超出画布，可能被裁切/);
  assert.match(outOfBounds.join(), /缺少 Excel 字段「材质」/);
  assert.doesNotMatch(outOfBounds.join(), /字段「颜色」为空/);

  const showEmpty = run({
    layers: [
      {
        type: "table",
        rows: "SKU | {SKU}\nColor | {颜色}",
        hideEmpty: false,
      },
    ],
  });
  assert.match(showEmpty.join(), /字段「颜色」为空/);

  const allHidden = run({
    layers: [
      {
        type: "table",
        rows: "Color | {颜色}",
        hideEmpty: true,
      },
    ],
  });
  assert.match(allHidden.join(), /已全部隐藏/);
});
