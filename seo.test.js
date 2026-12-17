import test from "node:test";
import assert from "node:assert/strict";
import {
  amazonMainName,
  amazonMainSettings,
  cacheKey,
  encodeOutput,
  normalizeSEO,
} from "./seo.js";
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

test("normalizeSEO 兼容旧数据默认关闭 amazonMain，并严格校验布尔值", () => {
  assert.equal(normalizeSEO().amazonMain, false);
  assert.equal(normalizeSEO({}).amazonMain, false);
  assert.equal(normalizeSEO({ amazonMain: "true" }).amazonMain, false);
  assert.equal(normalizeSEO({ amazonMain: 1 }).amazonMain, false);
  assert.equal(normalizeSEO({ amazonMain: true }).amazonMain, true);
});

test("amazonMainSettings 派生 1600 纯白合规配置并保留清理/抠图/增强/去白边/阴影且关闭深底背光", async () => {
  const base = {
    size: "1024",
    scale: "62",
    bg: "#1e2025",
    bgStyle: "radial-dark",
    trim: false,
    format: "webp",
    mode: "ai",
    model: "rmbg",
    hd: true,
    title: "Ribbed Exterior",
    cover: true,
    logoData: "data:image/png;base64,AAAA",
    layers: [{ type: "table", rows: "A | B" }],
    ocr: [{ x: 0, y: 0, w: 0.2, h: 0.1, enabled: true, text: "X" }],
    offset: { subject: [0.11, 0.21], text: [0.1, 0], logo: [-0.02, 0.02] },
    workflow: ["subject", "ocr", "text", "logo", "layers"],
    cleanup: { autoText: true, whitelist: "CIKR", top: 0.05 },
    enhance: { auto: true, exposure: 0.2 },
    defringe: { strength: 0.55, halo: 0.45 },
    shadow: { enabled: true, opacity: 25, softness: 50, offset: 8 },
    collage: { on: true, maxItems: 6, gap: 0.04 },
    seo: {
      slug: true,
      manifest: true,
      alt: "{商品名称} {SKU}",
      widths: [320, 640],
      quality: 82,
      minQuality: 50,
      targetKB: 120,
      transparent: true,
      amazonMain: true,
      resume: true,
    },
  };
  const snapshot = structuredClone(base);
  const derived = amazonMainSettings(base);

  // Pure function: original settings remain untouched.
  assert.deepEqual(base, snapshot);

  // Amazon main image compliance overrides.
  assert.equal(derived.size, "1600");
  assert.equal(derived.bg, "#ffffff");
  assert.equal(derived.bgStyle, "solid");
  assert.equal(derived.scale, "85");
  assert.equal(derived.trim, true);
  assert.equal(derived.format, "jpeg");
  assert.equal(derived.quality, "95");
  assert.equal(derived.title, "");
  assert.equal(derived.cover, false);
  assert.equal(derived.logoData, "");
  assert.deepEqual(derived.layers, []);
  assert.deepEqual(derived.ocr, []);
  assert.deepEqual(derived.workflow, ["subject"]);
  assert.deepEqual(derived.offset, {
    subject: [0, 0],
    text: [0, 0],
    logo: [0, 0],
  });
  assert.equal(derived.collage.on, false);
  assert.equal(derived.collage.maxItems, 6);

  // SEO overrides for Amazon output.
  assert.equal(derived.seo.transparent, false);
  assert.equal(derived.seo.amazonMain, false);
  assert.deepEqual(derived.seo.widths, []);
  assert.equal(derived.seo.quality, 95);
  assert.equal(derived.seo.targetKB, 0);
  assert.equal(derived.seo.manifest, true);

  // Preserved preprocessing, cutout, tone, edge defringe (with halo=0), and shadow.
  assert.deepEqual(derived.cleanup, base.cleanup);
  assert.equal(derived.mode, "ai");
  assert.equal(derived.model, "rmbg");
  assert.equal(derived.hd, true);
  assert.deepEqual(derived.enhance, base.enhance);
  assert.deepEqual(derived.defringe, { strength: 0.55, halo: 0 });
  assert.deepEqual(derived.shadow, base.shadow);

  // Encodes as 1600x1600 JPEG at 95% quality without extra width variants.
  let encodedQuality = 0;
  let encodedType = "";
  const canvas = {
    width: 1600,
    height: 1600,
    toBlob(cb, type, q) {
      encodedType = type;
      encodedQuality = q;
      cb(new Blob(["jpeg-bytes"], { type }));
    },
  };
  const encoded = await encodeOutput(
    canvas,
    { d: derived, p: { data: { SKU: "CK-01", 商品名称: "Piston" } } },
    amazonMainName("CK-01", 0),
    (s) => s.replace("{SKU}", "CK-01").replace("{商品名称}", "Piston"),
  );
  assert.equal(encodedType, "image/jpeg");
  assert.equal(encodedQuality, 0.95);
  assert.deepEqual(encoded.variants, []);
  assert.equal(encoded.meta.width, 1600);
  assert.equal(encoded.meta.height, 1600);
});

test("amazonMainName 生成安全合规的文件名主干并防范路径穿越与非法字符", () => {
  assert.equal(amazonMainName("CK-001", 0), "CK-001-01-amazon-main");
  assert.equal(amazonMainName("CK-001", 2), "CK-001-03-amazon-main");
  assert.equal(amazonMainName("CK-001"), "CK-001-01-amazon-main");
  assert.equal(amazonMainName("", 0), "pic-01-amazon-main");
  assert.equal(amazonMainName("   ", -5), "pic-01-amazon-main");
  assert.equal(amazonMainName("...", 0), "pic-01-amazon-main");

  const sanitized = amazonMainName('../bad\\path/SKU:01*?"<>|\x00', 0);
  assert.equal(sanitized, "bad_path_SKU_01-01-amazon-main");
  assert.ok(!/[\\/:*?"<>|\x00-\x1f]/.test(sanitized));
  assert.ok(!sanitized.includes(".."));

  const longName = amazonMainName("A".repeat(200), 0);
  assert.ok(longName.length <= 100);
  assert.ok(longName.endsWith("-01-amazon-main"));
});

test("清单存在 role 字段时附带 role 列标记 amazon-main", async () => {
  const rows = manifestRows([
    {
      name: "CK-01_01.jpeg",
      blob: new Blob(["main"]),
      meta: { sku: "CK-01", alt: "Piston CK-01", width: 1024, height: 1024 },
    },
    {
      name: "CK-01-01-amazon-main.jpeg",
      blob: new Blob(["amz"]),
      meta: {
        sku: "CK-01",
        alt: "Piston CK-01",
        width: 1600,
        height: 1600,
        role: "amazon-main",
      },
    },
  ]);
  const csv = rows.at(-1);
  assert.equal(csv.name, "images.csv");
  const text = await csv.blob.text();
  assert.equal(
    text,
    [
      "SKU,filename,alt,width,height,bytes,role",
      '"CK-01","CK-01_01.jpeg","Piston CK-01","1024","1024","4",""',
      '"CK-01","CK-01-01-amazon-main.jpeg","Piston CK-01","1600","1600","3","amazon-main"',
    ].join("\r\n"),
  );
});
