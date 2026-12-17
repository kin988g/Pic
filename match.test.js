import test from "node:test";
import assert from "node:assert/strict";
import { match } from "./match.js";
test("SKU、货号和文件夹匹配，排除冲突与缺图", () => {
  const files = [
    "red/2.png",
    "red/1.png",
    "t01-03.jpg",
    "a001_04.webp",
    "red/B002.png",
    "A0010.jpg",
  ].map((path) => ({ name: path.split("/").pop(), webkitRelativePath: path }));
  const result = match(
    [["SKU", "货号", "文件夹名称"], ["A001", "T01", "red"], ["B002"]],
    files,
  );
  assert.equal(result.products.length, 1);
  assert.deepEqual(result.products[0].files.map((f) => f.name).sort(), [
    "1.png",
    "2.png",
    "a001_04.webp",
    "t01-03.jpg",
  ]);
  assert.equal(result.errors.length, 3);
});

import { planMatch, finishMatch } from "./match.js";
const shots = (...names) =>
  names.map((path) => ({
    name: path.split("/").pop(),
    webkitRelativePath: path,
  }));
test("智能识别标题下的中英文列，保留模板原始字段和前导零", () => {
  const result = match(
    [
      ["产品列表"],
      ["Variant SKU", "Item No.", "Folder Name", "Title"],
      ["AB-001", "00042", "Blue", "配件"],
    ],
    shots(
      "ＡＢ＿００１（１）.png",
      "42主图.jpg",
      "Blue/x.webp",
      "ab 001–侧面.jpg",
    ),
  );
  assert.deepEqual(result.errors, []);
  assert.equal(result.products[0].files.length, 4);
  assert.equal(result.products[0].data.货号, "00042");
  assert.equal(result.products[0].data.商品名称, "配件");
  assert.equal(result.products[0].data.Title, "配件");
});
test("数字、补零和多种分隔符归一化后发生冲突时不自动分配", () => {
  const plan = planMatch(
    [["货号"], [42], ["0042"], ["a-1"], ["a_1"]],
    shots("00042.png", "a_1.jpg"),
  );
  assert.deepEqual(
    plan.entries.map((entry) => entry.hits.length),
    [2, 2],
  );
  assert.equal(finishMatch(plan).products.length, 0);
  for (const entry of plan.entries) entry.selected = entry.hits[0];
  assert.equal(finishMatch(plan).products.length, 2);
  assert.equal(finishMatch(plan).errors.length, 2);
});
test("自定义映射，跳过空行和超过精度的数值，支持手动分配未匹配图片", () => {
  const plan = planMatch(
    [["CodeX", "Description"], [51, "蓝色"], [], [1e17, "红色"]],
    shots("001.jpg", "0051-detail.png"),
    { SKU: 0, 商品名称: 1 },
  );
  assert.equal(plan.errors.length, 1);
  assert.equal(plan.products.length, 1);
  assert.equal(plan.entries[0].selected, -1);
  plan.entries[0].selected = 0;
  const { products } = finishMatch(plan);
  assert.equal(products[0].files.length, 2);
  assert.equal(products[0].data.SKU, "51");
  assert.equal(products[0].data.商品名称, "蓝色");
});
