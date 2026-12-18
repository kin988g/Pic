import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isValidOnnxHeader } from "../model-spec.js";

const MIRROR = process.env.HF_ENDPOINT?.replace(/\/+$/, "") || "https://hf-mirror.com";
const MODELS_DIR = path.resolve(process.cwd(), "models");

export const MODEL_MANIFEST = [
  {
    id: "dbnet-ppocrv4",
    slot: "文字水印检测（cleanup 面板 → 载入 DBNet 文字检测模型）",
    file: "ch_PP-OCRv4_det_infer.onnx",
    license: "Apache-2.0（可商用）",
    url: `${MIRROR}/SWHL/RapidOCR/resolve/main/PP-OCRv4/ch_PP-OCRv4_det_infer.onnx`,
  },
  {
    id: "realesr-general-x4v3",
    slot: "AI 2×/4×→2× 超分与去噪（超分面板 → 载入本地 .onnx 模型）",
    file: "realesr-general-x4v3.onnx",
    license: "BSD-3-Clause（可商用）",
    url: `${MIRROR}/Samo629/real-esrgan-onnx/resolve/main/realesr-general-x4v3-dynfix.onnx`,
  },
  {
    id: "migan-inpaint",
    slot: "智能擦除去水印（cleanup 面板 → 智能修复 → 载入 AI 修复模型）",
    file: "migan_pipeline_v2.onnx",
    license: "MIT（可商用）",
    url: `${MIRROR}/lxfater/inpaint-web/resolve/main/migan.onnx`,
  },
  {
    id: "isnet-general",
    slot: "通用高精度抠图 · WebGPU/CPU全兼容（本地抠图模型 → 选择 IS-Net）",
    file: "isnet-general-use.onnx",
    license: "Apache-2.0（可商用）",
    url: "https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-general-use.onnx",
  },
  {
    id: "birefnet-lite",
    slot: "高精度抠图 · WebGPU 推荐（本地抠图模型 → 选择 BiRefNet-lite）",
    file: "birefnet-lite-fp16.onnx",
    license: "MIT（可商用）",
    url: `${MIRROR}/onnx-community/BiRefNet_lite-ONNX/resolve/main/onnx/model_fp16.onnx`,
  },
  {
    id: "ben2",
    slot: "复杂反光/半透明边缘抠图 · WebGPU 推荐（本地抠图模型 → 选择 BEN2）",
    file: "ben2-fp16.onnx",
    license: "MIT（可商用）",
    url: `${MIRROR}/onnx-community/BEN2-ONNX/resolve/main/onnx/model_fp16.onnx`,
  },
];

function fmtMB(bytes) {
  return (bytes / 1048576).toFixed(2) + " MiB";
}

function verifyOnnxFile(filePath) {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(64);
    const n = fs.readSync(fd, buf, 0, 64, 0);
    return isValidOnnxHeader(new Uint8Array(buf.buffer, buf.byteOffset, n));
  } finally {
    fs.closeSync(fd);
  }
}

async function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  await pipeline(fs.createReadStream(filePath), hash);
  return hash.digest("hex");
}

async function downloadOne(item) {
  const dest = path.join(MODELS_DIR, item.file);
  const tmp = dest + ".part";

  const head = await fetch(item.url, {
    method: "HEAD",
    redirect: "follow",
    signal: AbortSignal.timeout(20000),
  });
  if (!head.ok) {
    throw new Error(`HEAD ${item.file} failed: HTTP ${head.status}`);
  }
  const expectedBytes = Number(head.headers.get("content-length") || 0);

  if (fs.existsSync(dest)) {
    const stat = fs.statSync(dest);
    if (
      expectedBytes > 0 &&
      stat.size === expectedBytes &&
      verifyOnnxFile(dest)
    ) {
      console.log(`✔ [已存在] ${item.file} (${fmtMB(stat.size)})`);
      return { ...item, bytes: stat.size, path: dest, skipped: true };
    }
  }

  console.log(`↓ [下载中] ${item.file} (${expectedBytes ? fmtMB(expectedBytes) : "未知大小"}) ...`);
  const res = await fetch(item.url, { redirect: "follow" });
  if (!res.ok || !res.body) {
    throw new Error(`GET ${item.file} failed: HTTP ${res.status}`);
  }

  let received = 0;
  let lastLog = Date.now();
  const nodeStream = Readable.fromWeb(res.body);
  nodeStream.on("data", (chunk) => {
    received += chunk.length;
    const now = Date.now();
    if (now - lastLog >= 2000) {
      lastLog = now;
      const pct = expectedBytes
        ? ` (${Math.min(100, Math.round((received / expectedBytes) * 100))}%)`
        : "";
      console.log(`  ... ${item.file}: ${fmtMB(received)}${pct}`);
    }
  });

  await pipeline(nodeStream, fs.createWriteStream(tmp));
  const stat = fs.statSync(tmp);
  if (expectedBytes > 0 && stat.size !== expectedBytes) {
    fs.rmSync(tmp, { force: true });
    throw new Error(
      `${item.file} 大小不完整：期望 ${expectedBytes}，实际 ${stat.size}`,
    );
  }
  if (!verifyOnnxFile(tmp)) {
    fs.rmSync(tmp, { force: true });
    throw new Error(`${item.file} 不是有效的 ONNX Protobuf 文件`);
  }

  fs.renameSync(tmp, dest);
  const sha = await sha256File(dest);
  console.log(`✔ [完成] ${item.file} (${fmtMB(stat.size)}) sha256=${sha.slice(0, 12)}...`);
  return { ...item, bytes: stat.size, sha256: sha, path: dest, skipped: false };
}

async function main() {
  fs.mkdirSync(MODELS_DIR, { recursive: true });
  const filter = process.argv.slice(2);
  const list = filter.length
    ? MODEL_MANIFEST.filter((m) => filter.includes(m.id))
    : MODEL_MANIFEST;

  const results = [];
  for (const item of list) {
    results.push(await downloadOne(item));
  }
  console.log("\n=== 本地模型下载汇总 ===");
  for (const r of results) {
    console.log(`- ${r.file} (${fmtMB(r.bytes)}) | ${r.license} | ${r.slot}`);
  }
}

main().catch((err) => {
  console.error("下载失败：", err.message || err);
  process.exit(1);
});
