import { setupShadow, normalizeShadow, drawShadow } from "./shadow";
import {
  setupCollage,
  normalizeCollage,
  resolveLabels,
  computeCollageLayout,
  drawCollageLabels,
} from "./collage";
import {
  setupDefringe,
  normalizeDefringe,
  applyDefringe,
  drawBacklight,
} from "./defringe";
import {
  setupRelight,
  normalizeRelight,
  activeRelight,
  applyRelightSmart,
  clearRelightCache,
  resolveEnvColor,
} from "./relight";
import {
  setupDeskew,
  normalizeDeskew,
  estimateDeskewAngle,
  applyDeskewCanvas,
} from "./deskew";
import { computeSafeSubjectBox } from "./layout";
import {
  setupEnhance,
  activeEnhance,
  normalizeEnhance,
  enhance,
} from "./enhance";
import {
  setupUpscale,
  normalizeUpscale,
  shouldUpscale,
  upscaleSource,
  upscaleSignature,
  loadUpscaleModel,
} from "./upscale";
import { photoWarnings } from "./photo-check";
import { decodePhoto } from "./decode.js";
import { showSteps } from "./steps.js";
import { alphaBounds } from "./frame.js";
import { detachFiles } from "./project-file.js";
import read from "read-excel-file";
import { setupWorkflow, normalizeWorkflow } from "./workflow";
import {
  setupLayers,
  normalizeLayers,
  drawLayers,
  measureTopContentBottom,
} from "./layers";
import "./layers.css";
import { inspect } from "./quality";
import { openGallery } from "./gallery";
import { runExport } from "./tasks";
import { LayoutGrid, Pencil } from "lucide";

import {
  createIcons,
  Layers,
  Import,
  Download,
  Columns2,
  SlidersHorizontal,
} from "lucide";
import { demo } from "./demo";
import { importProducts } from "./importer";
import { setupProjects } from "./projects";
import {
  setupSEO,
  normalizeSEO,
  encodeOutput,
  amazonMainSettings,
  amazonMainName,
} from "./seo";
import { editMask, normalizeMask, applyMask } from "./mask";
import { scanBatch } from "./ocr";
import { drawTitle } from "./layers";
import { parsePresets } from "./presets";
import { Undo2, Redo2 } from "lucide";
import { setupViewport, setupHistory } from "./viewport";

createIcons({
  icons: {
    Undo2,
    Redo2,
    LayoutGrid,
    Pencil,
    Layers,
    Import,
    Download,
    Columns2,
    SlidersHorizontal,
  },
});
const $ = (id) => document.getElementById(id),
  val = (id) => $(id).value,
  dialog = document.querySelector("dialog");
let products = demo,
  current = demo[0],
  idx = 0,
  errors = [],
  bg = "#ffffff",
  original = false,
  version = 0,
  urls = [];
function url(file) {
  let u = URL.createObjectURL(file);
  urls.push(u);
  return u;
}
function button(parent, label, fn) {
  let b = document.createElement("button");
  b.textContent = label;
  b.onclick = fn;
  $(parent).append(b);
  return b;
}
function expand(str, p, i) {
  return str.replace(/\{([^{}]+)\}/g, (_, k) =>
    k === "序号"
      ? String(i + 1).padStart(2, "0")
      : Object.hasOwn(p.data, k)
        ? p.data[k]
        : "",
  );
}
function list() {
  urls.forEach((u) => URL.revokeObjectURL(u));
  urls = [];
  $("list").replaceChildren();
  $("count").textContent = products.length + " 款";
  $("issues").hidden = !errors.length;
  $("issues").textContent = errors.length + " 项异常 · 查看";
  for (const p of products) {
    if (
      !Object.values(p.data)
        .join(" ")
        .toLowerCase()
        .includes(val("search").toLowerCase())
    )
      continue;
    let b = button("list", "", () => {
      $("edit").checked = false;
      current = p;
      idx = 0;
      list();
      preview();
    });
    b.classList.toggle("active", p === current);
    let img = new Image();
    img.loading = "lazy";
    img.src = url(p.files[0]);
    let span = document.createElement("span"),
      sub = document.createElement("em");
    span.textContent =
      p.data.商品名称 || p.data.产品名称 || p.data.名称 || p.data.SKU;
    sub.textContent = p.data.SKU + " · " + p.files.length + " 张";
    span.append(sub);
    b.append(img, span);
  }
}
function fields() {
  $("fields").replaceChildren();
  for (const k of [...Object.keys(current.data).filter(Boolean), "序号"])
    button("fields", "+ " + k, () => {
      $("title").value += "{" + k + "}";
      preview();
    });
}
function colors() {
  $("colors").replaceChildren();
  for (const c of [
    "#ffffff",
    "#f2f4f7",
    "#ffeed9",
    "#ffe4ec",
    "#dfecff",
    "#dbf7ef",
  ]) {
    let b = button("colors", "", () => {
      bg = c;
      $("bgStyle").value = "solid";
      colors();
      preview();
    });
    b.style.background = c;
    b.title = c;
    b.classList.toggle("active", bg === c && $("bgStyle").value === "solid");
  }
  let picker = document.createElement("input");
  picker.type = "color";
  picker.value = bg;
  picker.onchange = () => {
    bg = picker.value;
    $("bgStyle").value = "solid";
    colors();
    preview();
  };
  $("colors").append(picker);
}
async function load(file) {
  let img = new Image();
  img.src = URL.createObjectURL(file);
  try {
    await img.decode();
    return img;
  } finally {
    URL.revokeObjectURL(img.src);
  }
}
function removeBackground(ctx, w, h, diff) {
  const pixels = ctx.getImageData(0, 0, w, h),
    a = pixels.data;
  const [r, g, b] = a,
    limit = Number(diff) ** 2;
  const queue = new Int32Array(w * h);
  let end = 0;
  function add(n) {
    let i = n * 4;
    if (
      !a[i + 3] ||
      (a[i] - r) ** 2 + (a[i + 1] - g) ** 2 + (a[i + 2] - b) ** 2 <= limit
    ) {
      if (a[i + 3]) a[i + 3] = 0;
      else return;
      queue[end++] = n;
    }
  }
  for (let x = 0; x < w; x++) {
    add(x);
    add((h - 1) * w + x);
  }
  for (let y = 0; y < h; y++) {
    add(y * w);
    add(y * w + w - 1);
  }
  for (let j = 0; j < end; j++) {
    let n = queue[j];
    if (n % w) add(n - 1);
    if (n % w < w - 1) add(n + 1);
    if (n >= w) add(n - w);
    if (n < w * (h - 1)) add(n + w);
  }
  ctx.putImageData(pixels, 0, 0);
}
import { setupDrag } from "./drag";
import {
  setupOCR,
  drawOCR,
  normalizeOCR,
  recognize,
  loadTextDetModel,
} from "./ocr";
import {
  setupCleanup,
  normalizeCleanup,
  activeCleanup,
  cleanupSignature,
  cleanOriginal,
  applyCleanupAlpha,
  parseWhitelist,
  filterOcrRegions,
  mergeAutoRegions,
} from "./cleanup";
import {
  inpaintRegions,
  getInpaintModelVersion,
  loadInpaintModel,
} from "./inpaint";
import { fetchLocalModelManifest, syncLocalModels } from "./local-models";
import { setupRules } from "./rules";
import { setupPresets } from "./presets";
import {
  normalizeBgStyle,
  drawBackground,
  setupTemplates,
} from "./templates";
import {
  cutout,
  addWeights,
  downloadWeights,
  storedWeights,
  loadedWeights,
  clearWeights,
  modelReady,
  lastDevice,
  resetCutoutCache,
} from "./cutout";
import {
  getBridgeConfig,
  setBridgeConfig,
  refreshBridgeStatus,
  getBridgeStatus,
} from "./ai-bridge";
import { normalizeModel, variants, detectGPU, recommend } from "./model-spec";

const keys =
  "size scale mode diff title pos ink font width corner pattern format".split(
    " ",
  );
let logoData = "",
  logoVersion = 0;
const drag = setupDrag($("drag"), $("stage"), preview);
const ocr = setupOCR(
  $("ocr"),
  () => render(current, idx, capture(), { base: true }),
  preview,
);
const workflow = setupWorkflow($("workflow"), preview);
const layers = setupLayers($("layers"), preview);
const seo = setupSEO($("seo"), preview);
const tone = setupEnhance($("enhance"), preview, () =>
  decodePhoto(current.files[idx]),
);
const upscale = setupUpscale($("upscale"), preview);
const shadow = setupShadow($("shadow"), preview);
const defringe = setupDefringe($("defringe"), preview);
const relight = setupRelight($("relight"), preview);
const deskew = setupDeskew($("deskew"), preview);
const collage = setupCollage($("collage"), preview);
const cleanup = setupCleanup(
  $("cleanup"),
  () => decodePhoto(current.files[idx]),
  (canvas) => recognize(canvas),
  preview,
);
const weightControls = ["weightsGet", "weightsClear", "weightsFile"];
let shownDevice = null;
function licenseTag(variant) {
  return variant.commercial ? "[可商用]" : "[仅非商用]";
}
function renderSavedModels(saved, ready) {
  const listEl = $("weightsList");
  if (!listEl) return;
  const savedSet = new Set(saved);
  const ids = [...new Set([...saved, ...ready])].filter((id) => variants[id]);
  listEl.hidden = !ids.length;
  listEl.replaceChildren();
  for (const id of ids) {
    const v = variants[id];
    const row = document.createElement("div");
    row.className = "saved-model-item";
    const name = document.createElement("span");
    name.className = "saved-model-name";
    name.textContent = v.label;
    const badge = document.createElement("span");
    badge.className =
      "license-badge " + (v.commercial ? "commercial" : "noncommercial");
    badge.textContent =
      licenseTag(v) + (v.license ? " · " + v.license : "");
    const meta = document.createElement("em");
    meta.textContent = savedSet.has(id) ? "已保存" : "仅当前会话";
    row.append(name, badge, meta);
    listEl.append(row);
  }
}
async function describeWeights(message = "") {
  const saved = await storedWeights();
  const ready = loadedWeights();
  shownDevice = lastDevice();
  $("weightsClear").hidden = !saved.length;
  renderSavedModels(saved, ready);
  $("weightsStatus").textContent = [
    message,
    saved.length
      ? "已保存 " +
        saved
          .map((id) => variants[id].label + " " + licenseTag(variants[id]))
          .join("、")
      : "",
    shownDevice
      ? "当前推理：" +
        (shownDevice === "cuda"
          ? "本机独显 CUDA"
          : shownDevice === "webgpu"
            ? "WebGPU"
            : shownDevice === "sidecar"
              ? "本机 Sidecar"
              : "CPU，较慢")
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
async function loadWeights(task) {
  weightControls.forEach((id) => ($(id).disabled = true));
  try {
    const { id, warning } = await task();
    const v = variants[id];
    await describeWeights(
      [v.label + " " + licenseTag(v) + " 校验通过", warning]
        .filter(Boolean)
        .join("，"),
    );
    preview();
  } catch (err) {
    $("weightsStatus").textContent = err.message;
  } finally {
    weightControls.forEach((id) => ($(id).disabled = false));
  }
}
$("weightsFile").onchange = (e) => {
  const [file] = e.target.files;
  e.target.value = "";
  if (!file) return;
  $("weightsStatus").textContent = "正在校验模型…";
  loadWeights(() => addWeights(file));
};
$("weightsGet").onclick = () =>
  loadWeights(() =>
    downloadWeights((received, total) => {
      $("weightsStatus").textContent =
        "正在下载 " + Math.floor((received * 100) / total) + "%";
    }),
  );
$("weightsClear").onclick = async () => {
  if (
    !confirm(
      "删除已保存的本地抠图模型（IS-Net / BiRefNet / RMBG-1.4）？再次使用需重新载入或下载。",
    )
  )
    return;
  await clearWeights();
  await describeWeights("已删除");
  preview();
};
let localPackEntries = [];
let detectedGpuCaps = null;
detectGPU().then((gpu) => {
  detectedGpuCaps = gpu;
  const v = variants[recommend(gpu)];
  $("weightsGet").textContent =
    "下载 " + v.label + "（" + Math.round(v.bytes / 1048576) + " MiB）";
});
fetchLocalModelManifest().then((entries) => {
  localPackEntries = entries;
  const packEl = $("localPack");
  const infoEl = $("localPackInfo");
  if (!packEl || !entries.length) return;
  const totalMB = Math.round(
    entries.reduce((sum, e) => sum + e.bytes, 0) / 1048576,
  );
  infoEl.textContent = `检测到本机 models/ 目录共 ${entries.length} 个可商用 ONNX 模型（约 ${totalMB} MB）：${entries.map((e) => e.file).join("、")}。点击下方按钮自动校验并缓存到浏览器，无需逐个挑选文件。`;
  packEl.hidden = false;
  $("models").hidden = false;
  const summaryEl = $("models").querySelector("summary");
  if (summaryEl) {
    summaryEl.textContent = `本地 AI 模型包（本机就绪 ${entries.length} 个）`;
  }
});
if ($("localPackSync")) {
  $("localPackSync").onclick = async () => {
    const syncBtn = $("localPackSync");
    if (!localPackEntries.length || syncBtn.disabled) return;
    syncBtn.disabled = true;
    weightControls.forEach((id) => ($(id).disabled = true));
    try {
      const gpu = detectedGpuCaps ?? (await detectGPU());
      const res = await syncLocalModels({
        entries: localPackEntries,
        gpu,
        skipFp16WithoutGpu: !(gpu && gpu.f16),
        onProgress: ({ index, total, item, phase }) => {
          $("weightsStatus").textContent =
            `${phase === "fetch" ? "正在读取" : "正在缓存"} (${index}/${total})：${item.file}…`;
        },
        loaders: {
          cutout: (file) => addWeights(file),
          inpaint: (file) => loadInpaintModel(file),
          upscale: (file) => loadUpscaleModel(file),
          "text-det": (file) => loadTextDetModel(file),
        },
      });
      await Promise.all([
        describeWeights(
          `本机模型包已载入 ${res.loaded.length}/${res.total} 个` +
            (res.failed.length ? `（${res.failed.length} 个跳过）` : "，全引擎就绪"),
        ),
        upscale.refreshModels?.(),
        cleanup.refreshModels?.(),
      ]);
      preview();
    } catch (err) {
      $("weightsStatus").textContent = "一键载入失败：" + (err?.message || err);
    } finally {
      syncBtn.disabled = false;
      weightControls.forEach((id) => ($(id).disabled = false));
    }
  };
}
describeWeights();
{
  const onEl = $("gpuBridgeOn");
  const urlEl = $("gpuBridgeUrl");
  const testBtn = $("gpuBridgeTest");
  const badgeEl = $("gpuBridgeBadge");
  const statusEl = $("gpuBridgeStatus");
  if (onEl && urlEl && testBtn) {
    const syncBridgeUI = (st) => {
      const cfg = getBridgeConfig();
      onEl.checked = cfg.enabled;
      urlEl.value = cfg.endpoint;
      if (!cfg.enabled) {
        badgeEl.className = "license-badge";
        badgeEl.textContent = "未启用";
        statusEl.textContent = "未开启（当前使用浏览器本地引擎）";
        return;
      }
      if (st?.ok) {
        badgeEl.className = "license-badge commercial";
        badgeEl.textContent = st.provider?.includes("CUDA")
          ? "CUDA 已连接"
          : "已连接";
        const cutouts = (st.models?.cutout || []).join(" / ") || "无";
        statusEl.textContent = `已连接 ${st.device}（${st.latencyMs}ms）· 抠图：${cutouts} · 支持：${(st.capabilities || []).join(", ")}`;
      } else {
        badgeEl.className = "license-badge noncommercial";
        badgeEl.textContent = "离线";
        statusEl.textContent = `未连上 ${cfg.endpoint}（${st?.reason || "请先启动 start-3090-sidecar.ps1"}），将自动回退浏览器本地引擎`;
      }
    };
    const probeAndApply = async (shouldPreview = false) => {
      setBridgeConfig({ enabled: onEl.checked, endpoint: urlEl.value });
      if (!onEl.checked) {
        syncBridgeUI(null);
        resetCutoutCache();
        clearRelightCache();
        if (shouldPreview) preview();
        return;
      }
      testBtn.disabled = true;
      statusEl.textContent = "正在探测本机 GPU Sidecar…";
      try {
        const st = await refreshBridgeStatus();
        syncBridgeUI(st);
        resetCutoutCache();
        clearRelightCache();
        if (shouldPreview) preview();
      } finally {
        testBtn.disabled = false;
      }
    };
    onEl.onchange = () => probeAndApply(true);
    testBtn.onclick = () => probeAndApply(true);
    urlEl.onchange = () => {
      setBridgeConfig({ endpoint: urlEl.value });
      if (onEl.checked) probeAndApply(true);
    };
    if (getBridgeConfig().enabled) {
      probeAndApply(false);
    } else {
      syncBridgeUI(getBridgeStatus());
    }
  }
}
let mask = [];
function capture() {
  return {
    ...Object.fromEntries(keys.map((k) => [k, val(k)])),
    bg,
    bgStyle: val("bgStyle"),
    cover: $("cover").checked,
    trim: $("trim").checked,
    autoFit: $("autoFit").checked,
    hd: $("hd").checked,
    model: val("net"),
    shadow: shadow.get(),
    defringe: defringe.get(),
    relight: relight.get(),
    deskew: deskew.get(),
    collage: collage.get(),
    enhance: tone.get(),
    upscale: upscale.get(),
    cleanup: cleanup.get(),
    logoData,
    offset: drag.get(),
    ocr: ocr.get(),
    workflow: workflow.get(),
    layers: layers.get(),
    seo: seo.get(),
    mask: structuredClone(mask),
  };
}
function normalize(data) {
  const out = {};
  for (const k of keys) {
    const el = $(k),
      v = data[k];
    if (
      typeof v !== "string" ||
      v.length > 4096 ||
      (el.options && ![...el.options].some((o) => o.value === v)) ||
      (el.type === "range" &&
        (!Number.isFinite(+v) || +v < +el.min || +v > +el.max))
    )
      throw Error("无效设置 " + k);
    out[k] = v;
  }
  for (const color of [data.bg, data.ink])
    if (!/^#[0-9a-f]{6}$/i.test(color)) throw Error("无效颜色");
  if (
    data.logoData &&
    !/^data:image\/png;base64,[a-z0-9+/]+=*$/i.test(data.logoData)
  )
    throw Error("Logo 格式错误");
  const offset = {};
  for (const key of ["subject", "text", "logo"]) {
    offset[key] = [0, 1].map((i) => {
      const n = data.offset?.[key]?.[i];
      return Number.isFinite(n) && Math.abs(n) <= 1 ? n : 0;
    });
  }
  return {
    ...out,
    offset,
    bg: data.bg,
    bgStyle: normalizeBgStyle(data.bgStyle),
    logoData: data.logoData || "",
    cover: data.cover === true,
    trim: data.trim === true,
    autoFit: data.autoFit === true,
    hd: data.hd === true,
    model: normalizeModel(data),
    shadow: normalizeShadow(data.shadow),
    defringe: normalizeDefringe(data.defringe),
    relight: normalizeRelight(data.relight),
    deskew: normalizeDeskew(data.deskew),
    collage: normalizeCollage(data.collage),
    enhance: normalizeEnhance(data.enhance),
    upscale: normalizeUpscale(data.upscale),
    cleanup: normalizeCleanup(data.cleanup),
    ocr: normalizeOCR(data.ocr),
    workflow: normalizeWorkflow(data.workflow),
    layers: normalizeLayers(data.layers),
    seo: normalizeSEO(data.seo),
    mask: normalizeMask(data.mask),
  };
}
function updateLogo(data) {
  logoVersion++;
  logoData = data;
  $("logo").value = "";
  $("clearLogo").hidden = !data;
}
$("clearLogo").onclick = () => {
  updateLogo("");
  preview();
};
$("logo").onchange = async () => {
  const file = $("logo").files[0];
  if (!file) return;
  const v = ++logoVersion;
  try {
    const img = await load(file);
    if (v !== logoVersion) return;
    const c = document.createElement("canvas"),
      k = Math.min(1, 800 / Math.max(img.width, img.height));
    c.width = Math.max(1, Math.round(img.width * k));
    c.height = Math.max(1, Math.round(img.height * k));
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    updateLogo(c.toDataURL());
    preview();
  } catch {
    show("无法读取 Logo");
  }
};
function populate(value) {
  const data = normalize(value);
  for (const k of keys) $(k).value = data[k];
  bg = data.bg;
  $("bgStyle").value = data.bgStyle;
  $("cover").checked = data.cover;
  $("trim").checked = data.trim;
  $("autoFit").checked = data.autoFit;
  $("hd").checked = data.hd;
  tone.set(data.enhance);
  upscale.set(data.upscale);
  $("net").value = data.model;
  shadow.set(data.shadow);
  defringe.set(data.defringe);
  relight.set(data.relight);
  deskew.set(data.deskew);
  collage.set(data.collage);
  cleanup.set(data.cleanup);
  updateLogo(data.logoData);
  drag.set(data.offset);
  ocr.set(data.ocr);
  workflow.set(data.workflow);
  layers.set(data.layers);
  seo.set(data.seo);
  mask = data.mask;
  colors();
}
function apply(value) {
  populate(value);
  $("edit").checked = true;
  preview();
}
let routes, projects;
const getPresets = setupPresets(
  $("presets"),
  capture,
  apply,
  () => {
    routes?.update();
    invalidateRoutes();
    $("edit").checked = false;
    preview();
  },
  normalize,
);
setupTemplates(
  $("templates"),
  capture,
  (settings) => {
    const safe =
      isAI(settings) && !modelReady(settings.model)
        ? { ...settings, model: "lite" }
        : settings;
    apply(safe);
  },
  (name, settings) => getPresets.save(name, settings),
);
routes = setupRules($("routes"), getPresets, () => {
  invalidateRoutes();
  preview();
});
function isAI(d) {
  return d.mode === "ai" || d.mode === "kit";
}
const diagnostics = new WeakMap();
const cutoutKeys = new WeakMap();
const autoOcrRaw = new WeakMap();
const autoOcrFiltered = new WeakMap();
const inpaintCache = new WeakMap();

async function detectAutoTextRegions(file, img, whitelist) {
  const key = parseWhitelist(whitelist).join(",");
  let byWhitelist = autoOcrFiltered.get(file);
  if (byWhitelist?.has(key)) return byWhitelist.get(key);

  let rawPromise = autoOcrRaw.get(file);
  if (!rawPromise) {
    rawPromise = (async () => {
      const c = document.createElement("canvas");
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      const k = Math.min(1, 1400 / Math.max(w, h));
      c.width = Math.max(1, Math.round(w * k));
      c.height = Math.max(1, Math.round(h * k));
      try {
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        return await recognize(c);
      } finally {
        c.width = 0;
      }
    })();
    autoOcrRaw.set(file, rawPromise);
  }
  let rows;
  try {
    rows = await rawPromise;
  } catch (err) {
    if (autoOcrRaw.get(file) === rawPromise) autoOcrRaw.delete(file);
    throw err;
  }
  const regions = filterOcrRegions(rows, whitelist);
  if (!byWhitelist) {
    byWhitelist = new Map();
    autoOcrFiltered.set(file, byWhitelist);
  }
  byWhitelist.set(key, regions);
  return regions;
}

async function resolveCleanup(file, img, cleanupConfig) {
  const cfg = normalizeCleanup(cleanupConfig);
  if (!cfg.autoText) return cfg;
  const detected = await detectAutoTextRegions(file, img, cfg.whitelist);
  return mergeAutoRegions(cfg, detected);
}

function cutoutKeyFor(file, cleanupConfig, extraSig = "") {
  const baseSig = cleanupSignature(cleanupConfig);
  const inpaintSig =
    baseSig && cleanupConfig?.inpaintMode === "smart"
      ? `${baseSig}|m:${getInpaintModelVersion()}`
      : baseSig;
  const sig = extraSig ? `${inpaintSig}|up:${extraSig}` : inpaintSig;
  if (!sig) return file;
  let map = cutoutKeys.get(file);
  if (!map) {
    map = new Map();
    cutoutKeys.set(file, map);
  }
  if (!map.has(sig)) map.set(sig, {});
  return map.get(sig);
}

async function buildCleanedSource(file, originalImage, effectiveCleanup) {
  if (!activeCleanup(effectiveCleanup)) {
    return { canvas: originalImage, cached: false };
  }
  const hasEnabledRegions = effectiveCleanup.regions.some((r) => r.enabled);
  if (effectiveCleanup.inpaintMode === "smart" && hasEnabledRegions) {
    const key = `${cleanupSignature(effectiveCleanup)}|m:${getInpaintModelVersion()}`;
    let map = inpaintCache.get(file);
    if (map?.has(key)) {
      return { canvas: map.get(key), cached: true };
    }
    const base = cleanOriginal(originalImage, {
      ...effectiveCleanup,
      regions: [],
    });
    let repaired;
    try {
      repaired = await inpaintRegions(base, effectiveCleanup.regions, {
        crop: effectiveCleanup.crop,
        normalized: true,
        featherPx: 4,
      });
    } finally {
      if (base !== originalImage && base !== repaired) base.width = 0;
    }
    if (!map) {
      map = new Map();
      inpaintCache.set(file, map);
    }
    map.set(key, repaired);
    while (map.size > 3) {
      const oldestKey = map.keys().next().value;
      const oldestCanvas = map.get(oldestKey);
      map.delete(oldestKey);
      if (oldestCanvas && oldestCanvas !== originalImage) {
        oldestCanvas.width = 0;
      }
    }
    return { canvas: repaired, cached: true };
  }
  return {
    canvas: cleanOriginal(originalImage, effectiveCleanup),
    cached: false,
  };
}
async function render(
  p,
  i,
  d,
  { raw = false, base = false, cleanedOnly = false, boxes = {} } = {},
) {
  const file = p.files[i];
  const originalImage = await decodePhoto(file);
  const effectiveCleanup = !raw
    ? await resolveCleanup(file, originalImage, d.cleanup)
    : d.cleanup;
  const hasCleanup = !raw && activeCleanup(effectiveCleanup);
  const { canvas: cleanedSource, cached: cleanedCached } = hasCleanup
    ? await buildCleanedSource(file, originalImage, effectiveCleanup)
    : { canvas: originalImage, cached: false };
  const s = +d.size;
  const effectiveUpscale = normalizeUpscale(d.upscale);
  const c = document.createElement("canvas");
  c.width = c.height = s;
  const ctx = c.getContext("2d");
  try {
    if (cleanedOnly) {
      const factor = s / Math.max(cleanedSource.width, cleanedSource.height);
      const cw = Math.max(1, Math.round(cleanedSource.width * factor)),
        ch = Math.max(1, Math.round(cleanedSource.height * factor));
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, s, s);
      ctx.drawImage(cleanedSource, (s - cw) / 2, (s - ch) / 2, cw, ch);
      return c;
    }
    const cleanW = cleanedSource.naturalWidth || cleanedSource.width;
    const cleanH = cleanedSource.naturalHeight || cleanedSource.height;
    const doUpscale =
      !raw && shouldUpscale(cleanW, cleanH, s, effectiveUpscale.mode);
    const workingSource = doUpscale
      ? await upscaleSource(
          cleanedSource,
          s,
          effectiveUpscale,
          cutoutKeyFor(file, effectiveCleanup),
        )
      : cleanedSource;
    const upscaleSig = doUpscale ? upscaleSignature(effectiveUpscale, s) : "";
    const img =
      !raw && (base || d.workflow.includes("subject")) && isAI(d)
        ? await cutout(
            cutoutKeyFor(file, effectiveCleanup, upscaleSig),
            d.mode === "kit",
            d.hd,
            workingSource,
            d.model,
          )
        : workingSource;
    const factor =
      (s * (raw ? 1 : d.scale / 100)) / Math.max(img.width, img.height);
    const w = Math.max(1, Math.round(img.width * factor)),
      h = Math.max(1, Math.round(img.height * factor));
    if (raw) {
      ctx.drawImage(img, (s - w) / 2, (s - h) / 2, w, h);
      return c;
    }
    if (!d.seo.transparent || d.format === "jpeg")
      drawBackground(ctx, s, d.bg, d.bgStyle);
    function place(layer, x, y, w, h) {
      const [dx, dy] = d.offset[layer];
      return (boxes[layer] = [x + dx * s, y + dy * s, w, h]);
    }
    const expandStr = (str) => expand(str, p, i);
    const occupiedBottom = d.autoFit
      ? measureTopContentBottom(
          s,
          d.workflow.includes("layers") ? d.layers : [],
          expandStr,
          {
            ctx,
            header: d.workflow.includes("text")
              ? {
                  text: expandStr(d.title),
                  font: +d.font,
                  pos: d.pos,
                  cover: d.cover,
                  offsetY: d.offset?.text?.[1] || 0,
                }
              : null,
          },
        )
      : 0;
    function placeSubject(sw, sh) {
      if (d.autoFit && occupiedBottom > 0) {
        const marginBottom =
          d.shadow?.enabled && d.shadow.mode === "ground" ? 0.075 : 0.05;
        const box = computeSafeSubjectBox(
          s,
          sw,
          sh,
          +d.scale / 100,
          d.offset.subject,
          occupiedBottom,
          marginBottom,
        );
        return (boxes.subject = [box.x, box.y, box.width, box.height]);
      }
      const zoom = (s * +d.scale) / 100 / Math.max(sw, sh);
      const width = sw * zoom;
      const height = sh * zoom;
      return place("subject", (s - width) / 2, (s - height) / 2, width, height);
    }
    function deskewSurface(canvas) {
      if (!d.deskew?.enabled) return canvas;
      const t = canvas.getContext("2d", { willReadFrequently: true });
      const pixels = t.getImageData(0, 0, canvas.width, canvas.height).data;
      const est = estimateDeskewAngle(
        pixels,
        canvas.width,
        canvas.height,
        d.deskew,
      );
      if (!est.angle) return canvas;
      const rotated = applyDeskewCanvas(canvas, est.angle);
      if (rotated !== canvas) canvas.width = 0;
      return rotated;
    }
    const warnings = [];
    diagnostics.set(c, warnings);
    function inspectPhoto(subject) {
      if (!base) warnings.push(...photoWarnings(originalImage, subject));
    }
    async function prepare(width, height) {
      const temp = surface(img, width, height, d);
      const t = temp.getContext("2d", { willReadFrequently: true });
      if (hasCleanup && d.mode !== "keep")
        applyCleanupAlpha(t, width, height, effectiveCleanup);
      if (d.mask.length) applyMask(t, workingSource, d.mask);
      if (d.defringe.strength > 0) {
        const pixels = t.getImageData(0, 0, width, height);
        applyDefringe(pixels.data, width, height, d.defringe.strength);
        t.putImageData(pixels, 0, 0);
      }
      inspectPhoto(d.mode === "keep" && !d.mask.length ? undefined : temp);
      if (activeEnhance(d.enhance)) {
        const warning = enhance(t, d.enhance, workingSource);
        if (warning) warnings.push(warning);
      }
      if (activeRelight(d.relight)) {
        const pixels = t.getImageData(0, 0, width, height);
        await applyRelightSmart(
          pixels.data,
          width,
          height,
          d.relight,
          resolveEnvColor(d.bg, d.bgStyle),
        );
        t.putImageData(pixels, 0, 0);
      }
      return temp;
    }
    function composite(source, rect, crop = null) {
      drawBacklight(ctx, rect, d.defringe.halo);
      const warning = drawShadow(ctx, source, crop, rect, d.shadow);
      if (warning) warnings.push(warning);
      if (crop) ctx.drawImage(source, ...crop, ...rect);
      else ctx.drawImage(source, ...rect);
    }
    async function subject() {
      if (d.collage?.on && p.files.length > 1) {
        const files = p.files.slice(0, d.collage.maxItems);
        const entries = [];
        const extraCleaned = [];
        const seenWarnings = new Set();
        try {
          for (const file of files) {
            const isCurrent = file === p.files[i];
            const srcOrig = isCurrent ? originalImage : await decodePhoto(file);
            const srcCleanup = isCurrent
              ? effectiveCleanup
              : await resolveCleanup(file, srcOrig, d.cleanup);
            const srcHasCleanup = activeCleanup(srcCleanup);
            let srcClean = srcOrig;
            if (isCurrent) {
              srcClean = cleanedSource;
            } else if (srcHasCleanup) {
              const built = await buildCleanedSource(file, srcOrig, srcCleanup);
              srcClean = built.canvas;
              if (!built.cached && srcClean !== srcOrig)
                extraCleaned.push(srcClean);
            }
            const srcCleanW = srcClean.naturalWidth || srcClean.width;
            const srcCleanH = srcClean.naturalHeight || srcClean.height;
            const srcDoUpscale =
              !isCurrent &&
              shouldUpscale(srcCleanW, srcCleanH, s, effectiveUpscale.mode);
            const srcWork = isCurrent
              ? workingSource
              : srcDoUpscale
                ? await upscaleSource(
                    srcClean,
                    s,
                    effectiveUpscale,
                    cutoutKeyFor(file, srcCleanup),
                  )
                : srcClean;
            const srcUpSig = srcDoUpscale
              ? upscaleSignature(effectiveUpscale, s)
              : "";
            const srcImg = isCurrent
              ? img
              : isAI(d)
                ? await cutout(
                    cutoutKeyFor(file, srcCleanup, srcUpSig),
                    d.mode === "kit",
                    d.hd,
                    srcWork,
                    d.model,
                  )
                : srcWork;
            const ratio = Math.min(
              1,
              2000 / Math.max(srcImg.width, srcImg.height),
            );
            const tw = Math.max(1, Math.round(srcImg.width * ratio));
            const th = Math.max(1, Math.round(srcImg.height * ratio));
            let temp = surface(srcImg, tw, th, d);
            let t = temp.getContext("2d", { willReadFrequently: true });
            if (srcHasCleanup && d.mode !== "keep")
              applyCleanupAlpha(t, tw, th, srcCleanup);
            if (isCurrent && d.mask.length) applyMask(t, srcWork, d.mask);
            if (d.defringe.strength > 0) {
              const pixels = t.getImageData(0, 0, tw, th);
              applyDefringe(pixels.data, tw, th, d.defringe.strength);
              t.putImageData(pixels, 0, 0);
            }
            if (isCurrent)
              inspectPhoto(
                d.mode === "keep" && !d.mask.length ? undefined : temp,
              );
            if (activeEnhance(d.enhance)) {
              const warning = enhance(t, d.enhance, srcWork);
              if (warning && !seenWarnings.has(warning)) {
                seenWarnings.add(warning);
                warnings.push(warning);
              }
            }
            if (activeRelight(d.relight)) {
              const pixels = t.getImageData(0, 0, tw, th);
              await applyRelightSmart(
                pixels.data,
                tw,
                th,
                d.relight,
                resolveEnvColor(d.bg, d.bgStyle),
              );
              t.putImageData(pixels, 0, 0);
            }
            temp = deskewSurface(temp);
            t = temp.getContext("2d", { willReadFrequently: true });
            let crop;
            try {
              crop = alphaBounds(
                t.getImageData(0, 0, temp.width, temp.height).data,
                temp.width,
                temp.height,
              );
            } catch {
              crop = [0, 0, temp.width, temp.height];
            }
            entries.push({ canvas: temp, crop });
          }

          const safeW = s * 0.875;
          const scaleFrac = +d.scale / 100;
          const hasNote =
            d.collage.showNote && d.collage.noteText.trim().length > 0;
          const bottomReserve =
            (hasNote ? s * 0.085 : s * 0.04) +
            (d.collage.showLabels ? s * 0.065 : 0);
          const boxW = Math.min(safeW, s * scaleFrac * 1.1);
          const [dx, dy] = d.offset.subject;
          const boxX = (s - boxW) / 2 + dx * s;
          let boxH, boxY;
          if (d.autoFit && occupiedBottom > 0) {
            const topBound = Math.min(s * 0.82, occupiedBottom + s * 0.032);
            const bottomBound = Math.max(topBound + 1, s - bottomReserve);
            const availH = Math.max(1, bottomBound - topBound);
            boxH = Math.min(availH, s * scaleFrac * 0.68);
            const rawBoxY = topBound + (availH - boxH) / 2 + dy * s;
            boxY = Math.max(topBound, Math.min(bottomBound - boxH, rawBoxY));
          } else {
            const maxBoxH = Math.max(s * 0.15, s - bottomReserve - s * 0.0625);
            boxH = Math.min(maxBoxH, s * scaleFrac * 0.68);
            const rawBoxY = (s - boxH) / 2 + dy * s;
            boxY = Math.max(
              s * 0.04,
              Math.min(s - bottomReserve - boxH, rawBoxY),
            );
          }
          const placements = computeCollageLayout(
            entries.map((e) => ({ width: e.crop[2], height: e.crop[3] })),
            { x: boxX, y: boxY, width: boxW, height: boxH, canvasSize: s },
            d.collage.gap,
          );
          if (placements.length) {
            const minX = Math.min(...placements.map((r) => r[0]));
            const minY = Math.min(...placements.map((r) => r[1]));
            const maxX = Math.max(...placements.map((r) => r[0] + r[2]));
            const maxY = Math.max(...placements.map((r) => r[1] + r[3]));
            boxes.subject = [minX, minY, maxX - minX, maxY - minY];
          }
          for (let k = 0; k < entries.length; k++) {
            drawBacklight(ctx, placements[k], d.defringe.halo);
          }
          for (let k = 0; k < entries.length; k++) {
            const warning = drawShadow(
              ctx,
              entries[k].canvas,
              entries[k].crop,
              placements[k],
              d.shadow,
            );
            if (warning && !seenWarnings.has(warning)) {
              seenWarnings.add(warning);
              warnings.push(warning);
            }
          }
          for (let k = 0; k < entries.length; k++) {
            ctx.drawImage(
              entries[k].canvas,
              ...entries[k].crop,
              ...placements[k],
            );
          }
          if (!base) {
            const transparent = d.seo.transparent && d.format !== "jpeg";
            drawCollageLabels(
              ctx,
              s,
              placements,
              resolveLabels(files, p.data?.SKU, d.collage.labels),
              {
                ...d.collage,
                bg: transparent ? undefined : d.bg,
                bgStyle: transparent ? undefined : d.bgStyle,
              },
            );
          }
        } finally {
          for (const e of entries) e.canvas.width = 0;
          for (const el of extraCleaned) el.width = 0;
        }
        return;
      }
      if (d.trim) {
        const ratio = Math.min(1, 2000 / Math.max(img.width, img.height));
        let temp = await prepare(
          Math.max(1, Math.round(img.width * ratio)),
          Math.max(1, Math.round(img.height * ratio)),
        );
        try {
          temp = deskewSurface(temp);
          const t = temp.getContext("2d", { willReadFrequently: true });
          const crop = alphaBounds(
            t.getImageData(0, 0, temp.width, temp.height).data,
            temp.width,
            temp.height,
          );
          composite(temp, placeSubject(crop[2], crop[3]), crop);
        } finally {
          temp.width = 0;
        }
        return;
      }
      if (d.deskew?.enabled) {
        const ratio = Math.min(1, 2000 / Math.max(img.width, img.height));
        let temp = await prepare(
          Math.max(1, Math.round(img.width * ratio)),
          Math.max(1, Math.round(img.height * ratio)),
        );
        try {
          temp = deskewSurface(temp);
          composite(temp, placeSubject(temp.width, temp.height));
        } finally {
          temp.width = 0;
        }
        return;
      }
      const rect =
        d.autoFit && occupiedBottom > 0
          ? placeSubject(img.width, img.height)
          : place("subject", (s - w) / 2, (s - h) / 2, w, h);
      if (
        d.mask.length ||
        d.mode === "solid" ||
        activeEnhance(d.enhance) ||
        d.defringe.strength > 0 ||
        activeRelight(d.relight) ||
        (hasCleanup && d.mode !== "keep")
      ) {
        const temp = await prepare(
          Math.max(1, Math.round(rect[2])),
          Math.max(1, Math.round(rect[3])),
        );
        composite(temp, rect);
        temp.width = 0;
      } else {
        inspectPhoto(isAI(d) ? img : undefined);
        composite(img, rect);
      }
    }
    if (base) {
      await subject();
      return c;
    }
    const steps = {
      subject,
      ocr() {
        ctx.save();
        if (drawOCR(ctx, s, d.ocr, (str) => expand(str, p, i)))
          warnings.push("背景修复已回退到底色覆盖，请检查文字区域");
        ctx.restore();
      },
      text() {
        drawTitle(ctx, s, d, expand(d.title, p, i), place);
      },
      async logo() {
        if (d.logoData) {
          const logo = new Image();
          logo.src = d.logoData;
          await logo.decode();
          const k = (s * d.width) / 100 / Math.max(logo.width, logo.height);
          ctx.drawImage(
            logo,
            ...place(
              "logo",
              d.corner.includes("左") ? s * 0.04 : s * 0.96 - logo.width * k,
              d.corner.includes("上") ? s * 0.04 : s * 0.96 - logo.height * k,
              logo.width * k,
              logo.height * k,
            ),
          );
        }
      },
      layers() {
        return drawLayers(ctx, s, d.layers, (str) => expand(str, p, i), boxes);
      },
    };
    for (const id of d.workflow) {
      ctx.save();
      try {
        await steps[id]();
      } finally {
        ctx.restore();
      }
    }
    return c;
  } finally {
    if (!cleanedCached && cleanedSource !== originalImage)
      cleanedSource.width = 0;
  }
}
const overrides = new Map();
let draft = null;
const tabs = [...document.querySelectorAll("#tabs button")];
function selectTab(id) {
  for (const tab of tabs) {
    const active = tab.dataset.tab === id;
    tab.classList.toggle("active", active);
    $(tab.dataset.tab).hidden = !active;
    tab.setAttribute("aria-pressed", active);
  }
  $("rules").scrollTop = 0;
}
for (const tab of tabs) tab.onclick = () => selectTab(tab.dataset.tab);
selectTab("basic");
function lookup(p, i) {
  const custom = overrides.get(p.files[i]);
  return custom ? { name: "单图设置", settings: custom } : routes.resolve(p, i);
}
function batch() {
  const defaults = structuredClone(capture());
  const cache = new Map();
  return products.flatMap((p) =>
    p.files.map((file, i) => {
      const preset = lookup(p, i);
      if (preset && !cache.has(preset.settings))
        cache.set(preset.settings, normalize(preset.settings));
      return {
        p,
        i,
        name: preset?.name || "默认方案",
        d: preset ? cache.get(preset.settings) : defaults,
      };
    }),
  );
}
function check(p, i, d, boxes, canvas) {
  return inspect({
    p,
    i,
    d,
    boxes,
    canvas,
    expand: (str) => expand(str, p, i),
  }).concat(diagnostics.get(canvas) || []);
}
async function processImage({ p, i, d }) {
  const boxes = {};
  const canvas = await render(p, i, d, { boxes });
  return { canvas, warnings: check(p, i, d, boxes, canvas) };
}
function baseName(p, i, d) {
  return (
    expand(d.pattern, p, i)
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, "_")
      .trim()
      .slice(0, 120) || "pic"
  );
}
function lockSingle(active) {
  for (const el of document.querySelectorAll(
    "header,main>aside:first-child,main footer,#single,#auto,[data-tab=auto]",
  ))
    el.inert = active;
  $("singleBar").hidden = !active;
  $("single").hidden = active;
}
function begin({ p, i, d }) {
  draft = structuredClone(capture());
  history.reset();
  current = p;
  idx = i;
  original = false;
  $("compare").textContent = "查看原图";
  lockSingle(true);
  selectTab("basic");
  populate(d);
  list();
  preview();
}
function finish(save) {
  if (!draft) return;
  if (save) {
    overrides.set(current.files[idx], structuredClone(capture()));
    invalidate(current.files[idx]);
  }
  history.reset();
  populate(draft);
  draft = null;
  original = false;
  $("compare").textContent = "查看原图";
  lockSingle(false);
  preview();
}
$("accept").onclick = () => finish(true);
$("discard").onclick = () => finish(false);
$("single").onclick = () =>
  begin({ p: current, i: idx, d: lookup(current, idx)?.settings || capture() });
$("restore").onclick = () => {
  overrides.delete(current.files[idx]);
  invalidate(current.files[idx]);
  preview();
};
let stripProduct,
  stripUrls = [];
function strip() {
  if (stripProduct !== current) {
    stripUrls.forEach((url) => URL.revokeObjectURL(url));
    stripUrls = [];
    stripProduct = current;
    $("strip").replaceChildren();
    current.files.forEach((file, i) => {
      const b = button("strip", "", () => {
        idx = i;
        $("edit").checked = false;
        preview();
      });
      b.title = file.name;
      const img = new Image();
      img.alt = String(i + 1);
      img.loading = "lazy";
      img.src = URL.createObjectURL(file);
      stripUrls.push(img.src);
      b.append(img);
    });
  }
  const buttons = $("strip").children;
  for (const b of buttons) b.classList.toggle("active", b === buttons[idx]);
  $("strip").scrollLeft =
    buttons[idx].offsetLeft - $("strip").clientWidth / 2 + 25;
}

const statuses = new Map();
const reviewLabels = {
  pending: "待审核",
  approved: "已通过",
  rejected: "已驳回",
  excluded: "已排除",
};
function invalidate(file) {
  if (statuses.get(file) !== "excluded") statuses.delete(file);
}
function invalidateRoutes() {
  for (const file of statuses.keys())
    if (!overrides.has(file)) invalidate(file);
}
function invalidateDefaults() {
  if (!statuses.size) return;
  for (const p of products)
    p.files.forEach((file, i) => {
      if (statuses.has(file) && !lookup(p, i)) invalidate(file);
    });
}
let saveFrame;
function scheduleSave() {
  cancelAnimationFrame(saveFrame);
  saveFrame = requestAnimationFrame(() => projects.changed());
}
function session() {
  const settings = [],
    ids = new Map(),
    changes = [];
  for (const [j, p] of products.entries())
    p.files.forEach((file, i) => {
      const override = overrides.get(file),
        status = statuses.get(file);
      if (!override && !status) return;
      if (override && !ids.has(override))
        ids.set(override, settings.push(override) - 1);
      changes.push([j, i, ids.get(override) ?? -1, status || "pending"]);
    });
  return {
    products,
    state: {
      defaults: draft || capture(),
      settings,
      changes,
      errors,
      presets: getPresets(),
      rules: routes.get(),
      scope: val("scope"),
    },
  };
}
function restoreSession({ products: rows, state }) {
  const defaults = normalize(state.defaults),
    settings = state.settings.map(normalize);
  const presets = parsePresets(
    JSON.stringify({ version: 1, presets: state.presets }),
    normalize,
  );
  if (
    !Array.isArray(state.rules) ||
    !Array.isArray(state.errors) ||
    !rows.length
  )
    throw Error("项目配置不完整");
  const edits = state.changes.map(([j, i, id, status]) => {
    const file = rows[j]?.files[i];
    if (
      !file ||
      !Object.hasOwn(reviewLabels, status) ||
      !(id === -1 || settings[id])
    )
      throw Error("无效的单图记录");
    return { file, status, value: settings[id] };
  });
  overrides.clear();
  statuses.clear();
  for (const { file, status, value } of edits) {
    if (value) overrides.set(file, value);
    if (status !== "pending") statuses.set(file, status);
  }
  openEditor();
  products = rows;
  current = products[0];
  idx = 0;
  errors = state.errors.map(String);
  $("search").value = "";
  $("edit").checked = false;
  original = false;
  $("compare").textContent = "查看原图";
  $("scope").value = state.scope === "approved" ? "approved" : "valid";
  $("status").textContent =
    rows.reduce((n, p) => n + p.files.length, 0) + " 张已恢复";
  getPresets.set(presets);
  routes.set(state.rules);
  history.reset();
  populate(defaults);
  list();
  fields();
  preview();
}
const viewport = setupViewport($("stage"));
const history = setupHistory(capture, populate, () => {
  if (!draft) invalidateDefaults();
  preview();
});
projects = setupProjects(
  $("projects"),
  session,
  restoreSession,
  () => $("welcome").hidden,
);
$("scope").onchange = () => projects.changed();
function surface(img, w, h, d) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const t = c.getContext("2d");
  t.drawImage(img, 0, 0, w, h);
  if (d.mode === "solid") removeBackground(t, w, h, d.diff);
  return c;
}
$("trace").onclick = () => {
  const preset = draft ? null : lookup(current, idx);
  showSteps(
    {
      p: current,
      i: idx,
      d: preset?.settings || capture(),
      name: draft ? "单图编辑" : preset?.name || "默认方案",
    },
    render,
  );
};
$("paint").onclick = async () => {
  if (!draft) $("single").click();
  const target = draft,
    file = current.files[idx],
    d = capture();
  $("paint").disabled = true;
  try {
    const rawImg = await decodePhoto(file),
      effectiveCleanup = await resolveCleanup(file, rawImg, d.cleanup),
      hasCleanup = activeCleanup(effectiveCleanup),
      built = hasCleanup
        ? await buildCleanedSource(file, rawImg, effectiveCleanup)
        : { canvas: rawImg, cached: false },
      cleanedImg = built.canvas,
      effectiveUpscale = normalizeUpscale(d.upscale),
      cleanW = cleanedImg.naturalWidth || cleanedImg.width,
      cleanH = cleanedImg.naturalHeight || cleanedImg.height,
      paintSize = +d.size,
      paintUpscale = shouldUpscale(
        cleanW,
        cleanH,
        paintSize,
        effectiveUpscale.mode,
      ),
      img = paintUpscale
        ? await upscaleSource(
            cleanedImg,
            paintSize,
            effectiveUpscale,
            cutoutKeyFor(file, effectiveCleanup),
          )
        : cleanedImg,
      paintUpSig = paintUpscale
        ? upscaleSignature(effectiveUpscale, paintSize)
        : "",
      result = isAI(d)
        ? await cutout(
            cutoutKeyFor(file, effectiveCleanup, paintUpSig),
            d.mode === "kit",
            d.hd,
            img,
            d.model,
          )
        : img;
    if (draft !== target) {
      if (!built.cached && cleanedImg !== rawImg) cleanedImg.width = 0;
      return;
    }
    const k = Math.min(1, 2000 / Math.max(img.width, img.height)),
      w = Math.max(1, Math.round(k * img.width)),
      h = Math.max(1, Math.round(k * img.height));
    const processed = surface(result, w, h, d);
    if (hasCleanup && d.mode !== "keep")
      applyCleanupAlpha(processed.getContext("2d"), w, h, effectiveCleanup);
    const strokes = await editMask(
      surface(img, w, h, { mode: "keep" }),
      processed,
      mask,
    );
    if (!built.cached && cleanedImg !== rawImg) cleanedImg.width = 0;
    if (strokes && target === draft) {
      mask = strokes;
      preview();
    }
  } catch (e) {
    show("蒙版编辑失败", e.message);
  } finally {
    $("paint").disabled = false;
  }
};
$("scanAll").onclick = () => {
  const items = batch();
  const n = items.findIndex((x) => x.p === current && x.i === idx);
  items.unshift(...items.splice(n, 1));
  const scan = scanBatch(
    items,
    ({ p, i, d }) => render(p, i, d, { base: true }),
    ({ p, i, d }, rows) => {
      const file = p.files[i];
      overrides.set(file, { ...d, ocr: rows });
      invalidate(file);
      $("edit").checked = false;
      scheduleSave();
    },
  );
  scan.addEventListener("close", () => preview());
};

// Collapse slider bursts before decoding another full-resolution camera image.
let previewQueue = Promise.resolve();
async function preview() {
  const changed = history.record();
  if (changed && !draft) invalidateDefaults();
  projects?.changed();
  $("verdict").textContent =
    reviewLabels[statuses.get(current.files[idx]) || "pending"];
  $("scanAll").hidden = !!draft;

  const v = ++version;
  $("edgeOption").hidden = !isAI({ mode: val("mode") });
  $("tol").hidden = val("mode") !== "solid";
  $("file").textContent = current.files[idx].name;
  $("page").textContent = idx + 1 + " / " + current.files.length;
  try {
    strip();
    const saved = overrides.has(current.files[idx]);
    $("restore").hidden = !saved || !!draft;
    const preset = draft ? null : lookup(current, idx);
    if (!preset) $("edit").checked = false;
    const routed = preset && !$("edit").checked;
    $("routing").hidden = !preset;
    $("defaults").inert = !!routed;
    $("note").textContent = draft
      ? "单图编辑"
      : saved
        ? "单图设置"
        : preset
          ? "导出预设 · " + preset.name
          : "默认方案";
    const boxes = {},
      d = routed ? normalize(preset.settings) : capture();
    $("modelOption").hidden = $("edgeOption").hidden;
    $("models").hidden =
      !isAI(d) && $("edgeOption").hidden && !localPackEntries.length;
    if (isAI(d) && !modelReady(d.model)) $("models").open = true;
    const aiBusy = isAI(d) && d.workflow.includes("subject");
    const autoTextBusy = !!d.cleanup?.autoText;
    const smartInpaintBusy =
      d.cleanup?.inpaintMode === "smart" &&
      (autoTextBusy || d.cleanup.regions.some((r) => r.enabled));
    const upscaleBusy = d.upscale?.mode && d.upscale.mode !== "off";
    const busyLabels = [
      smartInpaintBusy
        ? "智能修复"
        : autoTextBusy
          ? "自动去字"
          : null,
      upscaleBusy && "2× 超分",
      aiBusy && "AI 抠图",
    ].filter(Boolean);
    $("busy").textContent = busyLabels.length
      ? busyLabels.join("、") + "中…"
      : "AI 抠图中…";
    $("busy").hidden = original || !busyLabels.length;
    const next = previewQueue.then(() => {
      if (v === version)
        return render(current, idx, d, { raw: original, boxes });
    });
    previewQueue = next.then(
      () => {},
      () => {},
    );
    const c = await next;
    if (v !== version) {
      if (c) c.width = 0;
      return;
    }
    $("stage").replaceChildren(c);
    viewport.bind(c);
    c.classList.toggle("transparent", d.seo.transparent && d.format !== "jpeg");

    drag.bind(c, routed ? {} : boxes);
    if (!routed && !original) layers.bind(c, boxes);
    const warnings = original ? [] : check(current, idx, d, boxes, c);
    $("check").textContent = original
      ? "原图"
      : warnings.length
        ? "⚠ " + warnings.join(" · ")
        : d.size +
          " × " +
          d.size +
          " px  ·  " +
          d.format.toUpperCase() +
          "  ·  " +
          baseName(current, idx, d);
    $("check").classList.toggle("warn", !!warnings.length);
    $("check").title = $("check").textContent;
    if (lastDevice() !== shownDevice) describeWeights();
  } catch (e) {
    if (v === version) {
      $("stage").textContent = "预览失败 · " + e.message;
      $("check").textContent = "";
    }
  } finally {
    if (v === version) $("busy").hidden = true;
  }
}
$("edit").onchange = preview;
$("rules").oninput = (e) => {
  if (e.target.id === "bgStyle") {
    if (val("bgStyle") === "radial-light") bg = "#eff1f5";
    else if (val("bgStyle") === "radial-dark") bg = "#1e2025";
    colors();
    preview();
    return;
  }
  if (
    keys.includes(e.target.id) ||
    ["cover", "trim", "autoFit", "hd", "net"].includes(e.target.id)
  )
    preview();
};
$("search").oninput = list;
$("compare").onclick = () => {
  original = !original;
  $("compare").textContent = original ? "返回效果" : "查看原图";
  preview();
};
for (const [id, d] of [
  ["prev", -1],
  ["next", 1],
])
  $(id).onclick = () => {
    $("edit").checked = false;
    idx = (idx + d + current.files.length) % current.files.length;
    preview();
  };
function show(title, text = "", form = false) {
  $("heading").textContent = title;
  $("report").textContent = text;
  $("form").hidden = !form;
  dialog.showModal();
}
$("open").onclick = () => show("导入素材", "", true);
$("issues").onclick = () => show("导入异常", errors.join("\n"));
function openEditor() {
  $("welcome").hidden = true;
  document.querySelector("main").hidden = false;
}
$("example").onclick = () => {
  openEditor();
  $("status").textContent = "示例项目";
  list();
  fields();
  preview();
};
$("catalog").onclick = $("open").onclick;
$("pick").onclick = $("quick").onclick = () => $("photos").click();
$("photos").onchange = () => {
  const files = Array.from($("photos").files);
  $("photos").value = "";
  if (files.length) importBatch(files);
};
$("run").onclick = () => importBatch();
async function importBatch(photos) {
  const quick = !!photos;
  const inDialog = dialog.open;
  const report = inDialog ? $("report") : $("photoError");
  report.textContent = "";
  const run = quick ? $(inDialog ? "quick" : "pick") : $("run");
  const label = run.textContent;
  const controls = [
    "excel",
    "folder",
    "advanced",
    "run",
    "quick",
    "pick",
    "catalog",
    "example",
    "open",
  ];
  controls.forEach((id) => ($(id).disabled = true));
  $("projects").inert = true;
  try {
    let result, name;
    if (quick) {
      const used = new Set();
      const rows = photos.map((file) => {
        if (!/\.(jpe?g|png|webp)$/i.test(file.name))
          throw Error("请先将 HEIC 等格式转为 JPG、PNG 或 WebP。");
        const stem = file.name.replace(/\.[^.]+$/, "").trim() || "Photo";
        let sku = stem,
          n = 2;
        while (used.has(sku.toLowerCase())) sku = stem + "-" + n++;
        used.add(sku.toLowerCase());
        return { data: { SKU: sku, 商品名称: stem, 货号: sku }, files: [file] };
      });
      result = { products: rows, errors: [] };
      name = "实拍 · " + rows[0].data.SKU;
    } else {
      if (!$("excel").files.length || !$("folder").files.length)
        throw Error("请选择 Excel 和图片目录");
      const sheet = $("excel").files[0];
      const rows = await read(sheet);
      if (!dialog.open) return;
      result = await importProducts(
        rows,
        Array.from($("folder").files),
        $("advanced").checked,
      );
      if (!result || !dialog.open) return;
      if (!result.products.length)
        throw Error("没有可用匹配\n" + result.errors.join("\n"));
      name = sheet.name.replace(/\.xlsx$/i, "");
    }
    if (
      overrides.size &&
      !confirm("导入新素材会清除本批次的单图设置，继续吗？")
    )
      return;
    await detachFiles(result.products, (n, total) => {
      if (inDialog && !dialog.open) throw Error("已取消");
      if (n % 20 === 0) run.textContent = "复制图片 " + n + "/" + total;
    });
    openEditor();
    $("edit").checked = false;
    original = false;
    $("compare").textContent = "查看原图";
    overrides.clear();
    statuses.clear();
    history.reset();
    $("scope").value = "valid";
    products = result.products;
    errors = result.errors;
    current = products[0];
    idx = 0;
    $("search").value = "";
    $("status").textContent =
      products.reduce((n, p) => n + p.files.length, 0) +
      (quick ? " 张已导入" : " 张已匹配");
    projects.newProject(name);
    dialog.close();
    list();
    fields();
    preview();
  } catch (e) {
    report.textContent = e.message;
  } finally {
    controls.forEach((id) => ($(id).disabled = false));
    $("projects").inert = false;
    run.textContent = label;
  }
}
$("gallery").onclick = () => {
  const gallery = openGallery({
    items: batch(),
    render: processImage,
    edit: begin,
    errors,
    getStatus: ({ p, i }) => statuses.get(p.files[i]) || "pending",
    setStatus: ({ p, i }, status) => {
      if (status === "pending") statuses.delete(p.files[i]);
      else statuses.set(p.files[i], status);
      scheduleSave();
    },
    presetNames: getPresets().map((p) => p.name),
    applyPreset: (items, name) => {
      const preset = getPresets().find((p) => p.name === name);
      if (!preset) return;
      const d = normalize(preset.settings);
      for (const item of items) {
        overrides.set(item.p.files[item.i], d);
        item.d = d;
        item.name = name;
      }
      scheduleSave();
    },
  });
  gallery.addEventListener("close", () => preview());
};
$("save").onclick = async () => {
  try {
    const items = batch().filter(({ p, i }) => {
      const status = statuses.get(p.files[i]);
      return val("scope") === "approved"
        ? status === "approved"
        : !status || status === "approved";
    });
    if (!items.length)
      return show(
        "没有符合导出范围的图片",
        "请先在批量审核中通过图片，或调整导出范围。",
      );
    const { count, cancelled } = await runExport(items, async (item) => {
      const { canvas, warnings } = await processImage(item);
      let out;
      try {
        const { p, i, d } = item;
        out = await encodeOutput(canvas, item, baseName(p, i, d), (str) =>
          expand(str, p, i),
        );
      } finally {
        canvas.width = 0;
      }
      const combinedWarnings = [...warnings, ...out.warnings];
      const variants = [...(out.variants ?? [])];
      if (item.d.seo?.amazonMain && item.i === 0) {
        const { p, i, d } = item;
        const amazonD = amazonMainSettings(d);
        const amazonCanvas = await render(p, i, amazonD);
        try {
          const amazonDiag = diagnostics.get(amazonCanvas) || [];
          const amazonOut = await encodeOutput(
            amazonCanvas,
            { p, i, d: amazonD },
            amazonMainName(p.data?.SKU, i),
            (str) => expand(str, p, i),
          );
          if (amazonOut.meta) amazonOut.meta.role = "amazon-main";
          variants.push({
            base: amazonOut.base,
            blob: amazonOut.blob,
            meta: amazonOut.meta,
          });
          combinedWarnings.push(
            ...amazonDiag.map((w) => "Amazon 主图：" + w),
            ...amazonOut.warnings.map((w) => "Amazon 主图：" + w),
          );
        } finally {
          amazonCanvas.width = 0;
        }
      }
      return { ...out, variants, warnings: combinedWarnings };
    });
    $("status").textContent = cancelled
      ? "导出已取消"
      : "已生成 " + count + " 张";
  } catch (e) {
    show("导出失败", e.message);
  }
};
colors();
