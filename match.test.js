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
