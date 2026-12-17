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
function removeBackground(ctx, w, h) {
  const pixels = ctx.getImageData(0, 0, w, h),
    a = pixels.data;
  const [r, g, b] = a,
    limit = Number(val("diff")) ** 2;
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
async function render(p, i, raw = false) {
  const img = await load(p.files[i]),
    s = +val("size");
  const c = document.createElement("canvas");
  c.width = c.height = s;
  const ctx = c.getContext("2d");
  const factor =
    (s * (raw ? 1 : +val("scale") / 100)) / Math.max(img.width, img.height);
  const w = Math.max(1, Math.round(img.width * factor)),
    h = Math.max(1, Math.round(img.height * factor));
  if (raw) {
    ctx.drawImage(img, (s - w) / 2, (s - h) / 2, w, h);
    return c;
  }
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, s, s);
  const temp = document.createElement("canvas");
  temp.width = w;
  temp.height = h;
  let t = temp.getContext("2d");
  t.drawImage(img, 0, 0, w, h);
  if ($("mode").selectedIndex) removeBackground(t, w, h);
  ctx.drawImage(temp, (s - w) / 2, (s - h) / 2);
  let y = [0.88, 0.12, 0.5][$("pos").selectedIndex] * s,
    f = (s * val("font")) / 100;
  if ($("cover").checked) ctx.fillRect(0, y - f * 0.8, s, f * 1.6);
  ctx.fillStyle = val("ink");
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = "bold " + f + "px sans-serif";
  ctx.fillText(expand(val("title"), p, i), s / 2, y, s * 0.94);
  if ($("logo").files.length) {
    const logo = await load($("logo").files[0]),
      k = (s * val("width")) / 100 / Math.max(logo.width, logo.height);
    ctx.drawImage(
      logo,
      val("corner").includes("左") ? s * 0.04 : s * 0.96 - logo.width * k,
      val("corner").includes("上") ? s * 0.04 : s * 0.96 - logo.height * k,
      logo.width * k,
      logo.height * k,
    );
  }
  return c;
}
async function preview() {
  const v = ++version;
  $("tol").hidden = !$("mode").selectedIndex;
  $("file").textContent = current.files[idx].name;
  $("page").textContent = idx + 1 + " / " + current.files.length;
  try {
    let c = await render(current, idx, original);
    if (v === version) $("stage").replaceChildren(c);
  } catch {
    if (v === version) $("stage").textContent = "图片或 Logo 无法读取";
  }
}
$("rules").oninput = preview;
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
          const c = await render(p, i),
            blob = await new Promise((resolve) =>
              c.toBlob(resolve, "image/" + val("format"), 0.92),
            );
          const base =
            expand(val("pattern"), p, i)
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
        } catch {
          bad.push(file.name);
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
