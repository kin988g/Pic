import test from "node:test";
import assert from "node:assert/strict";
import { cacheKey, encodeOutput, normalizeSEO } from "./seo.js";
import { checkZip, manifestRows } from "./tasks.js";

test("默认导出不含清单、变体或有损质量调整", async () => {
  const canvas = {
    width: 800,
    height: 800,
    toBlob(cb, type, q) {
      assert.equal(q, 0.92);
      cb(new Blob(["abc"], { type }));
    },
  };
  const result = await encodeOutput(canvas, { d: { format: "webp" } }, "BL-01");
  assert.equal(result.base, "BL-01");
  assert.deepEqual(result.variants, []);
  assert.equal(manifestRows([result]).length, 1);
});
test("附加宽度有界且去重，文件名按需清理，压缩尽量接近上限", async () => {
  assert.deepEqual(
    normalizeSEO({ widths: "10,128 128, 320，640,980,2300,Infinity" }).widths,
    [128, 320, 640, 980],
  );
  const canvas = {
    width: 800,
    height: 800,
    toBlob(cb, type, q) {
      cb(new Blob([new Uint8Array(q * 2048)], { type }));
    },
  };
  const result = await encodeOutput(
    canvas,
    { d: { format: "jpeg", seo: { slug: true, targetKB: 1 } } },
    "MÉTAL 玩具 4",
  );
  assert.equal(result.base, "metal-玩具-4");
  assert.equal(result.blob.size, 1024);
});
test("清单防公式注入及 CSV 转义，ZIP 上限保护", async () => {
  const [{}, csv] = manifestRows([
    {
      name: "1.png",
      blob: new Blob(["img"]),
      meta: { sku: "=danger", alt: 'a,"b"', width: 128, height: 128 },
    },
  ]);
  assert.equal(
    await csv.blob.text(),
    'SKU,filename,alt,width,height,bytes\r\n"\'=danger","1.png","a,""b""","128","128","3"',
  );
  assert.throws(() => checkZip(Array(65535)), /数量/);
  assert.throws(
    () => checkZip([{ name: "big.png", blob: { size: 2 ** 32 - 1 } }]),
    /容量/,
  );
});
test("缓存区分同名不同图片、设置、商品信息", async () => {
  const key = (data = "abc", d = {}, sku = "1") =>
    cacheKey({
      d,
      i: 0,
      p: { files: [new File([data], "f.png")], data: { SKU: sku } },
    });
  const plain = await key();
  assert.equal(await key(), plain);
  assert.notEqual(await key("def"), plain);
  assert.notEqual(await key("abc", { size: 200 }), plain);
  assert.notEqual(await key("abc", {}, "2"), plain);
});
test("体积目标不可达时遵守最低质量并发出提醒", async () => {
  const calls = [];
  const canvas = {
    width: 800,
    height: 800,
    toBlob(cb, type, q) {
      calls.push(q);
      cb(new Blob([new Uint8Array(2048 * q)], { type }));
    },
  };
  const result = await encodeOutput(
    canvas,
    { d: { format: "webp", seo: { minQuality: 80, targetKB: 1 } } },
    "demo",
  );
  assert.equal(Math.min(...calls), 0.8);
  assert.match(result.warnings.join(""), /超过目标/);
});
