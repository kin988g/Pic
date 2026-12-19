// Discovers and one-click syncs locally downloaded commercial ONNX models
// served from dev/preview `/__local-models/` into browser Cache Storage.

import { classifyLocalModel } from "./model-spec.js";

const MANIFEST_URL = "/__local-models/manifest.json";

export function classifyLocalPackEntry(entry) {
  const file = String(entry?.file || "").trim();
  const bytes = Number(entry?.bytes || 0);
  if (!file || !/\.onnx$/i.test(file) || !(bytes > 0)) return null;

  const cutoutVariant = classifyLocalModel(file, bytes);
  if (cutoutVariant) {
    return {
      slot: "cutout",
      variant: cutoutVariant,
      file,
      bytes,
      url: entry.url || `/__local-models/${encodeURIComponent(file)}`,
    };
  }
  if (/(migan|lama|inpaint)/i.test(file)) {
    return {
      slot: "inpaint",
      file,
      bytes,
      url: entry.url || `/__local-models/${encodeURIComponent(file)}`,
    };
  }
  if (/(realesr|esrgan|span|swin2sr|espcn|upscale)/i.test(file)) {
    return {
      slot: "upscale",
      file,
      bytes,
      url: entry.url || `/__local-models/${encodeURIComponent(file)}`,
    };
  }
  if (/(dbnet|pp-?ocr|det_infer|text[-_]?det)/i.test(file)) {
    return {
      slot: "text-det",
      file,
      bytes,
      url: entry.url || `/__local-models/${encodeURIComponent(file)}`,
    };
  }
  return null;
}

export async function fetchLocalModelManifest(fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== "function") return [];
  try {
    const res = await fetchImpl(MANIFEST_URL, { cache: "no-store" });
    if (!res?.ok) return [];
    const ct = res.headers?.get?.("content-type") || "";
    if (!ct.includes("application/json")) return [];
    const data = await res.json();
    const list = Array.isArray(data?.models) ? data.models : [];
    return list.map(classifyLocalPackEntry).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Select the highest-value non-redundant models from a local pack manifest:
 * - Cutout: keeps every distinct commercial cutout variant (IS-Net, BiRefNet, BEN2),
 *   ordered with IS-Net first for universal CPU/WebGPU compatibility.
 * - Inpaint / Upscale / Text-Det: picks the first (or preferred lightweight) entry per slot.
 */
export function selectSyncPlan(entries, opts = {}) {
  const gpu = opts.gpu || null;
  const plan = [];
  const seenSlots = new Set();
  const seenCutout = new Set();

  const cutouts = entries.filter(
    (e) => e.slot === "cutout" && e.variant !== "birefnet-hr-local",
  );
  // Prioritize IS-Net (WebGPU + WASM universal), then BiRefNet, then BEN2
  const cutoutRank = { "isnet-local": 0, "birefnet-local": 1, "ben2-local": 2 };
  cutouts.sort(
    (a, b) => (cutoutRank[a.variant] ?? 9) - (cutoutRank[b.variant] ?? 9),
  );
  for (const item of cutouts) {
    // Skip fp16-only cutouts if the caller explicitly knows WebGPU f16 is unavailable
    if (
      opts.skipFp16WithoutGpu &&
      /fp16/i.test(item.file) &&
      !(gpu && gpu.f16)
    ) {
      continue;
    }
    if (seenCutout.has(item.variant)) continue;
    seenCutout.add(item.variant);
    plan.push(item);
  }

  for (const slot of ["inpaint", "upscale", "text-det"]) {
    const candidates = entries.filter((e) => e.slot === slot);
    if (!candidates.length || seenSlots.has(slot)) continue;
    // Prefer compact/fast weights first (smaller bytes)
    candidates.sort((a, b) => a.bytes - b.bytes);
    seenSlots.add(slot);
    plan.push(candidates[0]);
  }

  return plan;
}

export async function syncLocalModels({
  entries,
  loaders,
  fetchImpl = globalThis.fetch,
  onProgress = () => {},
  gpu = null,
  skipFp16WithoutGpu = false,
}) {
  const plan = selectSyncPlan(entries || [], { gpu, skipFp16WithoutGpu });
  const loaded = [];
  const failed = [];

  for (let i = 0; i < plan.length; i++) {
    const item = plan[i];
    const loader = loaders?.[item.slot];
    if (typeof loader !== "function") continue;
    onProgress({ index: i + 1, total: plan.length, item, phase: "fetch" });
    try {
      const res = await fetchImpl(item.url);
      if (!res?.ok) throw new Error(`HTTP ${res?.status || 0}`);
      const buf = await res.arrayBuffer();
      const file =
        typeof File === "function"
          ? new File([buf], item.file, { type: "application/octet-stream" })
          : {
              name: item.file,
              size: buf.byteLength,
              arrayBuffer: async () => buf,
            };
      onProgress({ index: i + 1, total: plan.length, item, phase: "load" });
      await loader(file, item);
      loaded.push(item);
    } catch (err) {
      failed.push({ item, error: err?.message || String(err) });
    }
  }

  return { loaded, failed, total: plan.length };
}
