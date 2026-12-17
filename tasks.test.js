import test from "node:test";
import assert from "node:assert/strict";
import { unzipSync } from "fflate";
import { allocateName, packImages, runExport } from "./tasks.js";

test("压缩包保留中文名及原始字节，自动处理大小写冲突", async () => {
  const used = new Set(),
    names = ["商品A", "商品a", "商品A"].map((base) =>
      allocateName(used, base, "image/png"),
    );
  assert.deepEqual(names, ["商品A.png", "商品a_2.png", "商品A_3.png"]);
  const zip = await packImages(
    names.map((name, i) => ({ name, blob: new Blob([new Uint8Array([i])]) })),
  );
  const files = unzipSync(new Uint8Array(await zip.arrayBuffer()));
  assert.deepEqual(Object.keys(files), names);
  names.forEach((name, i) => assert.deepEqual([...files[name]], [i]));
});
test("空批次不会打开窗口或发起下载", async () => {
  assert.deepEqual(await runExport([], () => assert.fail()), {
    count: 0,
    cancelled: false,
  });
});
