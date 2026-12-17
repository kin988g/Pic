import read from "read-excel-file";
import { zipSync } from "fflate";
import {
  createIcons,
  Layers,
  Import,
  Download,
  Columns2,
  SlidersHorizontal,
} from "lucide";
import { demo } from "./demo";
import { match } from "./match";
createIcons({
  icons: { Layers, Import, Download, Columns2, SlidersHorizontal },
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
      colors();
      preview();
    });
    b.style.background = c;
    b.title = c;
    b.classList.toggle("active", bg === c);
  }
  let picker = document.createElement("input");
  picker.type = "color";
  picker.value = bg;
  picker.onchange = () => {
    bg = picker.value;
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
import { setupOCR, drawOCR, normalizeOCR } from "./ocr";
import { setupRules } from "./rules";
import { setupPresets } from "./presets";
import { cutout } from "./cutout";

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
function capture() {
  return {
    ...Object.fromEntries(keys.map((k) => [k, val(k)])),
    bg,
    cover: $("cover").checked,
    logoData,
    offset: drag.get(),
    ocr: ocr.get(),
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
    logoData: data.logoData || "",
    cover: data.cover === true,
    ocr: normalizeOCR(data.ocr),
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
function apply(value) {
  const data = normalize(value);
  for (const k of keys) $(k).value = data[k];
  bg = data.bg;
  $("cover").checked = data.cover;
  updateLogo(data.logoData);
  drag.set(data.offset);
  ocr.set(data.ocr);
  colors();
  $("edit").checked = true;
  preview();
}
let routes;
const getPresets = setupPresets(
  $("presets"),
  capture,
  apply,
  () => {
    routes?.update();
    $("edit").checked = false;
    preview();
  },
  normalize,
);
routes = setupRules($("routes"), getPresets, preview);
async function render(p, i, d, { raw = false, base = false, boxes = {} } = {}) {
  const img =
    !raw && d.mode === "ai" ? await cutout(p.files[i]) : await load(p.files[i]);
  const s = +d.size;
  const c = document.createElement("canvas");
  c.width = c.height = s;
  const ctx = c.getContext("2d");
  const factor =
    (s * (raw ? 1 : d.scale / 100)) / Math.max(img.width, img.height);
  const w = Math.max(1, Math.round(img.width * factor)),
    h = Math.max(1, Math.round(img.height * factor));
  if (raw) {
    ctx.drawImage(img, (s - w) / 2, (s - h) / 2, w, h);
    return c;
  }
  ctx.fillStyle = d.bg;
  ctx.fillRect(0, 0, s, s);
  function place(layer, x, y, w, h) {
    const [dx, dy] = d.offset[layer];
    return (boxes[layer] = [x + dx * s, y + dy * s, w, h]);
  }
  const rect = place("subject", (s - w) / 2, (s - h) / 2, w, h);
  if (d.mode === "solid") {
    const temp = document.createElement("canvas");
    temp.width = w;
    temp.height = h;
    const t = temp.getContext("2d");
    t.drawImage(img, 0, 0, w, h);
    removeBackground(t, w, h, d.diff);
    ctx.drawImage(temp, ...rect);
  } else ctx.drawImage(img, ...rect);
  if (base) return c;
  ctx.save();
  drawOCR(ctx, s, d.ocr, (str) => expand(str, p, i));
  ctx.restore();
  const y = { 底部: 0.88, 顶部: 0.12, 居中: 0.5 }[d.pos] * s;
  const f = (s * d.font) / 100;
  const text = expand(d.title, p, i);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = "bold " + f + "px sans-serif";
  const tw = Math.min(ctx.measureText(text).width, s * 0.94);
  const [tx, ty] = place("text", (s - tw) / 2, y - f * 0.65, tw, f * 1.3);
  if (!text) delete boxes.text;
  if (d.cover) ctx.fillRect(0, ty - 0.15 * f, s, f * 1.6);
  ctx.fillStyle = d.ink;
  ctx.fillText(text, tx + tw / 2, ty + f * 0.65, s * 0.94);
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
  return c;
}
async function preview() {
  const v = ++version;
  $("tol").hidden = val("mode") !== "solid";
  $("file").textContent = current.files[idx].name;
  $("page").textContent = idx + 1 + " / " + current.files.length;
  try {
    const preset = routes?.resolve(current, idx);
    if (!preset) $("edit").checked = false;
    const routed = preset && !$("edit").checked;
    $("routing").hidden = !preset;
    $("defaults").inert = !!routed;
    $("note").textContent = preset ? "导出预设 · " + preset.name : "默认方案";
    const boxes = {},
      d = routed ? normalize(preset.settings) : capture();
    $("busy").hidden = d.mode !== "ai" || original;
    const c = await render(current, idx, d, { raw: original, boxes });
    if (v !== version) return;
    $("stage").replaceChildren(c);
    drag.bind(c, routed ? {} : boxes);
  } catch (e) {
    if (v === version) $("stage").textContent = "预览失败 · " + e.message;
  } finally {
    if (v === version) $("busy").hidden = true;
  }
}
$("edit").onchange = preview;
$("rules").oninput = (e) => {
  if (keys.includes(e.target.id) || e.target.id === "cover") preview();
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
$("run").onclick = async () => {
  try {
    if (!$("excel").files.length || !$("folder").files.length)
      throw Error("请选择 Excel 和图片目录");
    const result = match(
      await read($("excel").files[0]),
      Array.from($("folder").files),
    );
    if (!result.products.length)
      throw Error("没有可用匹配\n" + result.errors.join("\n"));
    $("edit").checked = false;
    products = result.products;
    errors = result.errors;
    current = products[0];
    idx = 0;
    $("search").value = "";
    $("status").textContent =
      products.reduce((n, p) => n + p.files.length, 0) + " 张已匹配";
    dialog.close();
    list();
    fields();
    preview();
  } catch (e) {
    $("report").textContent = e.message;
  }
};
$("save").onclick = async () => {
  const defaults = structuredClone(capture());
  const files = Object.create(null),
    used = new Set(),
    bad = [];
  let done = 0;
  document.querySelector("main").inert = true;
  $("open").disabled = $("save").disabled = true;
  try {
    for (const p of products)
      for (const [i, file] of p.files.entries()) {
        $("status").textContent = "处理中 " + ++done;
        try {
          const preset = routes.resolve(p, i),
            d = preset ? normalize(preset.settings) : defaults,
            c = await render(p, i, d),
            blob = await new Promise((resolve) =>
              c.toBlob(resolve, "image/" + d.format, 0.92),
            );
          const base =
            expand(d.pattern, p, i)
              .replace(/[\\/:*?"<>|\x00-\x1f]/g, "_")
              .trim()
              .slice(0, 120) || "pic";
          const ext = "." + blob.type.split("/")[1];
          let name = base + ext,
            n = 1;
          while (used.has(name.toLowerCase())) name = base + "_" + ++n + ext;
          used.add(name.toLowerCase());
          files[name] = new Uint8Array(await blob.arrayBuffer());
          c.width = 0;
        } catch (e) {
          bad.push(file.name + " · " + e.message);
        }
      }
    if (used.size) {
      const link = document.createElement("a");
      link.href = URL.createObjectURL(
        new Blob([zipSync(files, { level: 0 })], { type: "application/zip" }),
      );
      link.download = "Pic-Studio.zip";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    }
    $("status").textContent = "已生成 " + used.size + " 张";
    if (bad.length) show("处理失败", bad.join("\n"));
  } catch (e) {
    show("导出失败", e.message);
  } finally {
    document.querySelector("main").inert = false;
    $("open").disabled = $("save").disabled = false;
  }
};
list();
fields();
colors();
preview();
