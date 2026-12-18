function integer(value, fallback, min, max) {
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

export function normalizeSEO(value) {
  const v = value ?? {};
  return {
    slug: v.slug === true,
    manifest: v.manifest === true,
    alt: typeof v.alt === "string" ? v.alt.slice(0, 500) : "{商品名称} {SKU}",
    widths: [
      ...new Set(
        String(v.widths ?? "")
          .split(/[,，\s]+/)
          .map((x) => integer(x, 0, 32, 4096))
          .filter(Boolean),
      ),
    ].slice(0, 4),
    quality: integer(v.quality, 92, 10, 100),
    minQuality: Math.min(
      integer(v.quality, 92, 10, 100),
      integer(v.minQuality, 10, 10, 100),
    ),
    targetKB: integer(v.targetKB, 0, 0, 50000),
    transparent: v.transparent === true,
    amazonMain: v.amazonMain === true,
    resume: v.resume === true,
  };
}

function cleanName(value, fallback = "pic") {
  const cleaned = String(value ?? "")
    .trim()
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, "_")
    .replace(/\.{2,}/g, "_")
    .replace(/\s+/g, "-")
    .replace(/_+/g, "_")
    .slice(0, 80)
    .replace(/^[_.\-]+|[_.\-]+$/g, "");
  return cleaned || fallback;
}

export function amazonMainName(sku, index = 0) {
  const n = Number.isFinite(Number(index))
    ? Math.max(0, Math.floor(Number(index)))
    : 0;
  const seq = String(n + 1).padStart(2, "0");
  return `${cleanName(sku)}-${seq}-amazon-main`;
}

export function amazonMainSettings(baseSettings = {}) {
  const base = baseSettings ?? {};
  const baseSeo = normalizeSEO(base.seo);
  return {
    ...base,
    size: "1600",
    bg: "#ffffff",
    bgStyle: "solid",
    scale: "85",
    trim: true,
    format: "jpeg",
    quality: "95",
    title: "",
    cover: false,
    logoData: "",
    layers: [],
    ocr: [],
    workflow: ["subject"],
    offset: { subject: [0, 0], text: [0, 0], logo: [0, 0] },
    mask: Array.isArray(base.mask) ? base.mask : [],
    shadow:
      base.shadow && typeof base.shadow === "object"
        ? {
            ...base.shadow,
            opacity: Number.isFinite(base.shadow.opacity)
              ? Math.min(26, base.shadow.opacity)
              : base.shadow.opacity,
          }
        : base.shadow,
    autoFit: false,
    defringe: {
      strength: 0,
      ...(base.defringe ?? {}),
      halo: 0,
    },
    relight: {
      preset: "off",
      strength: 0,
      angle: -45,
      rim: 0,
      wrap: 0,
    },
    collage: {
      ...(base.collage ?? {}),
      on: false,
    },
    seo: {
      ...baseSeo,
      quality: 95,
      minQuality: Math.min(95, baseSeo.minQuality),
      targetKB: 0,
      transparent: false,
      amazonMain: false,
      widths: [],
    },
  };
}

export function setupSEO(container, refresh) {
  container.innerHTML = `
 <article>
 <strong>独立站图片优化</strong>
 <label><input data-seo="slug" type="checkbox">文件名转小写，用连字符分词</label>
 <label><input data-seo="manifest" type="checkbox">附带图片与 ALT 清单 CSV</label>
 <input data-seo="alt" maxlength="500" aria-label="ALT 模板" placeholder="ALT 模板，如 {商品名称} {SKU}">
 <label>额外宽度 px<input data-seo="widths" placeholder="320,640" maxlength="50"></label>
 <small data-hint>保留主图，最多另存 4 个宽度，范围 32–4096 px。</small>
 <label>质量 %<input data-seo="quality" type="number" min="10" max="100"></label>
 <label>最低质量 %<input data-seo="minQuality" type="number" min="10" max="100"></label>
 <label>目标 KB<input data-seo="targetKB" type="number" min="0" max="50000"></label>
 <small>质量适用于 WebP 和 JPEG。目标填 0 关闭，无法达标时保留图片并提醒。</small>
 <label><input data-seo="transparent" type="checkbox">透明画布（PNG / WebP）</label>
 <label><input data-seo="amazonMain" type="checkbox">同时导出 Amazon 1600px 纯白合规主图（去文字/Logo/表格）</label>
 <label><input data-seo="resume" type="checkbox">在本机缓存导出结果</label>
 <small>刷新后重新导入原素材，使用相同设置导出，可复用已完成项。缓存含成图与商品信息。</small>
 <button type="button">清空导出缓存</button>
 <output role="status"></output>
 </article>`;
  const inputs = Array.from(container.querySelectorAll("[data-seo]"));
  function get() {
    return normalizeSEO(
      Object.fromEntries(
        inputs.map((el) => [
          el.dataset.seo,
          el.type === "checkbox" ? el.checked : el.value,
        ]),
      ),
    );
  }
  function hint() {
    const d = get();
    container.querySelector("[data-seo=alt]").disabled = !d.manifest;
    container.querySelector("[data-hint]").textContent =
      "保留主图，最多另存 4 个宽度，范围 32–4096 px。" +
      (d.widths.length ? "已设 " + d.widths.join("、") + " px。" : "");
  }
  function set(value) {
    const v = normalizeSEO(value);
    for (const el of inputs)
      el[el.type === "checkbox" ? "checked" : "value"] = v[el.dataset.seo];
    hint();
  }
  for (const el of inputs)
    el.oninput = () => {
      hint();
      refresh();
    };
  container.querySelector("button").onclick = async () => {
    const out = container.querySelector("output");
    try {
      await cacheOp("clear");
      out.textContent = "已清空本机导出缓存。";
    } catch {
      out.textContent = "无法访问本机缓存。";
    }
  };
  set();
  return { get, set };
}

function encode(canvas, mime, quality) {
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) => {
        if (!blob?.size || blob.type !== mime)
          reject(Error("浏览器无法编码 " + mime));
        else resolve(blob);
      },
      mime,
      quality / 100,
    ),
  );
}
async function compress(canvas, mime, settings) {
  const { quality, targetKB } = settings;
  const max = targetKB * 1024;
  let blob = await encode(canvas, mime, quality);
  if (!max || blob.size <= max || mime === "image/png") return blob;
  let low = settings.minQuality,
    high = quality - 1;
  let best = null;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const trial = await encode(canvas, mime, mid);
    if (trial.size <= max) {
      best = trial;
      low = mid + 1;
    } else {
      if (trial.size < blob.size) blob = trial;
      high = mid - 1;
    }
  }
  return best ?? blob;
}

export async function encodeOutput(canvas, { d, p }, base, expand) {
  const opt = normalizeSEO(d.seo);
  const warnings = [];
  if (opt.slug)
    base =
      base
        .normalize("NFKD")
        .toLowerCase()
        .replace(/\p{M}/gu, "")
        .replace(/[^\p{L}\p{N}]+/gu, "-")
        .replace(/^-|-$/g, "") || "pic";
  const alt = opt.manifest ? expand(opt.alt).trim() : "";
  if (opt.manifest && !alt) warnings.push("ALT 文本为空");
  if (opt.transparent && d.format === "jpeg")
    warnings.push("JPEG 无透明通道，已保留背景色");
  async function output(c, name) {
    const blob = await compress(c, "image/" + d.format, opt);
    if (opt.targetKB && blob.size > opt.targetKB * 1024)
      warnings.push(
        c.width +
          " px 图片超过目标大小（" +
          Math.ceil(blob.size / 1024) +
          " KB）",
      );
    const meta = opt.manifest
      ? { sku: p.data.SKU ?? "", alt, width: c.width, height: c.height }
      : null;
    return { base: name, blob, meta };
  }
  const primary = await output(canvas, base);
  const variants = [];
  for (const width of opt.widths) {
    if (canvas.width === width) continue;
    const copy = document.createElement("canvas");
    copy.width = width;
    copy.height = Math.max(
      1,
      Math.round((canvas.height * width) / canvas.width),
    );
    const ctx = copy.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(canvas, 0, 0, width, copy.height);
    variants.push(await output(copy, base + "-" + width + "w"));
    copy.width = 0;
  }
  return { ...primary, variants, warnings };
}

// Never store source photos. The key includes the actual input bytes and all
// settings, including data URLs for logos/layers, rather than file names alone.
async function digest(data) {
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash), (x) =>
    x.toString(16).padStart(2, "0"),
  ).join("");
}
export async function cacheKey({ d, p, i }) {
  const file = p.files[i];
  const bytes = await digest(await file.arrayBuffer());
  return digest(
    new TextEncoder().encode(
      JSON.stringify([
        "pic-v2",
        bytes,
        file.name,
        file.webkitRelativePath,
        file.type,
        p.data,
        i,
        d,
      ]),
    ),
  );
}
export async function cacheOp(method, key, value) {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open("pic-export-v1", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("results");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(
        "results",
        method === "get" ? "readonly" : "readwrite",
      );
      const s = tx.objectStore("results");
      const req =
        method === "get"
          ? s.get(key)
          : method === "put"
            ? s.put(value, key)
            : s.clear();
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
