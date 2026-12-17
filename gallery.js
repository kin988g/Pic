import "./gallery.css";

const PAGE_SIZE = 12;

function thumbnail(canvas) {
  const thumb = document.createElement("canvas");
  thumb.width = thumb.height = 240;
  const ctx = thumb.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(canvas, 0, 0, thumb.width, thumb.height);
  const data = thumb.toDataURL("image/jpeg", 0.88);
  thumb.width = 0;
  return data;
}

// Cache compressed previews only for this dialog's lifetime. Prioritize the
// active page, with at most one full-resolution render outstanding.
export function openGallery({ items, render, edit, errors = [] }) {
  const dialog = document.createElement("dialog");
  dialog.className = "pic-gallery";
  dialog.setAttribute("aria-label", "批量预览");
  dialog.innerHTML = `
    <div class="gallery-bar">
      <h2>批量预览</h2>
      <output></output>
      <button type="button" autofocus>关闭</button>
    </div>
    <div class="gallery-bar">
      <button class="blue" type="button">检查全部</button>
      <label><input type="checkbox">仅看异常</label>
      <span>点击图片返回编辑</span>
    </div>
    <details hidden><summary></summary><div></div></details>
    <div class="gallery-grid"></div>
    <div class="gallery-pages"><button type="button">上一页</button><span></span><button type="button">下一页</button></div>
  `;
  const [close, check, prev, next] = dialog.querySelectorAll("button");
  const filter = dialog.querySelector("input");
  const output = dialog.querySelector("output");
  const grid = dialog.querySelector(".gallery-grid");
  const pageLabel = dialog.querySelector(".gallery-pages span");
  const details = dialog.querySelector("details");
  if (errors.length) {
    details.hidden = false;
    details.querySelector("summary").textContent =
      "导入异常 · " + errors.length + " 项";
    details.querySelector("div").textContent = errors.join("\n");
  }
  const results = new Map();
  const cards = new Map();
  let page = 0,
    all = false,
    busy = false,
    paused = false;
  function fill(card, item) {
    const result = results.get(item);
    const box = card.querySelector(".gallery-box");
    const note = card.querySelector(".gallery-note");
    if (!result) {
      box.textContent = "等待预览";
      return;
    }
    if (result.src) {
      const img = new Image();
      img.alt = "";
      img.src = result.src;
      box.replaceChildren(img);
    } else box.textContent = "预览失败";
    note.textContent = result.warnings.join(" · ");
  }
  function makeCard(item) {
    const card = document.createElement("button");
    card.type = "button";
    card.innerHTML = `<span class="gallery-box"></span><strong></strong><span class="gallery-rule"></span><span class="gallery-note"></span>`;
    const file = item.p.files[item.i].name;
    const rule = item.p.data.SKU + " · " + (item.name || "默认方案");
    card.title = file + " · " + rule;
    card.querySelector("strong").textContent = file;
    card.querySelector(".gallery-rule").textContent = rule;
    card.onclick = () => {
      dialog.close();
      edit(item);
    };
    fill(card, item);
    return card;
  }
  function update() {
    const issues = items.filter((item) => results.get(item)?.warnings.length);
    const subset = filter.checked ? issues : items;
    const pages = Math.max(1, Math.ceil(subset.length / PAGE_SIZE));
    page = Math.min(page, pages - 1);
    const visible = subset.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
    if (results.size === items.length) all = false;
    check.disabled = results.size === items.length;
    check.textContent = all
      ? "停止检查"
      : check.disabled
        ? "检查完成"
        : paused
          ? "继续检查"
          : "检查全部";
    output.textContent = `已检查 ${results.size} / ${items.length} 张 · 异常 ${issues.length} 张`;
    pageLabel.textContent = `${page + 1} / ${pages}`;
    prev.disabled = !page;
    next.disabled = page + 1 >= pages;
    if (!visible.length) {
      cards.clear();
      grid.textContent = !items.length
        ? "没有可预览的图片"
        : check.disabled
          ? "未发现异常"
          : "已检查的图片暂无异常，可继续检查全部。";
    } else if (
      visible.length !== cards.size ||
      visible.some((item) => !cards.has(item))
    ) {
      cards.clear();
      for (const item of visible) cards.set(item, makeCard(item));
      grid.replaceChildren(...cards.values());
    }
  }
  async function pump() {
    if (busy || !dialog.open || paused) return;
    const item =
      Array.from(cards.keys()).find((it) => !results.has(it)) ||
      (all && items.find((it) => !results.has(it)));
    if (!item) return;
    busy = true;
    const box = cards.get(item)?.querySelector(".gallery-box");
    if (box) box.textContent = "正在处理…";
    let canvas, result;
    try {
      const rendered = await render(item);
      canvas = rendered.canvas;
      if (!dialog.open) return;
      result = { src: thumbnail(canvas), warnings: rendered.warnings || [] };
    } catch (err) {
      result = { warnings: [err?.message || "图片无法处理"] };
    } finally {
      if (canvas) canvas.width = 0;
      busy = false;
    }
    if (!dialog.open) return;
    results.set(item, result);
    if (cards.has(item)) fill(cards.get(item), item);
    update();
    // Yield to input and painting even if the supplied renderer is synchronous.
    setTimeout(pump, 0);
  }
  function navigate(to) {
    page = to;
    paused = false;
    update();
    grid.scrollTop = 0;
    pump();
  }
  check.onclick = () => {
    all = !all;
    paused = !all;
    update();
    pump();
  };
  prev.onclick = () => navigate(page - 1);
  next.onclick = () => navigate(page + 1);
  filter.onchange = () => navigate(0);
  close.onclick = () => dialog.close();
  dialog.onclose = () => {
    results.clear();
    cards.clear();
    dialog.remove();
  };
  document.body.append(dialog);
  dialog.showModal();
  navigate(0);
  return dialog;
}
