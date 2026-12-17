import "./gallery.css";

const PAGE_SIZE = 12;

// Spread picks across products, then alternate image positions. Keep the
// snapshot stable as approvals remove items from a filtered view.
function representative(items) {
  if (items.length <= 10) return items.slice();
  const groups = new Map();
  for (const item of items) {
    if (!groups.has(item.p)) groups.set(item.p, []);
    groups.get(item.p).push(item);
  }
  const products = [...groups.values()];
  const result = [];
  for (let round = 0; result.length < 10; round++) {
    const available = products.filter((group) => group.length > round);
    const count = Math.min(available.length, 10 - result.length);
    for (let slot = 0; slot < count; slot++) {
      const index =
        count === 1
          ? 0
          : Math.round((slot * (available.length - 1)) / (count - 1));
      const group = available[index];
      const offset = products.length >= 10 ? slot : products.indexOf(group);
      result.push(group[(offset + round) % group.length]);
    }
  }
  return result;
}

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
const statuses = {
  pending: "待审核",
  approved: "已通过",
  rejected: "已驳回",
  excluded: "已排除",
};
const shortcuts = { p: "pending", a: "approved", r: "rejected", x: "excluded" };
export function openGallery({
  items,
  render,
  edit,
  errors = [],
  getStatus,
  setStatus,
  presetNames = [],
  applyPreset,
}) {
  const selected = new Set();
  const local = new Map();
  const status = (item) => getStatus?.(item) || local.get(item) || "pending";
  const mark = (item, value) => {
    local.set(item, value);
    setStatus?.(item, value);
  };
  const revisions = new Map();
  let subset = [],
    compareItem,
    request,
    originalURL;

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
      <select aria-label="审核状态"><option value="">全部状态</option></select>
      <input type="search" aria-label="搜索图片" placeholder="搜索 SKU、文件名、方案">
      <button type="button" class="sample" aria-pressed="false">抽检 10 张</button>
      <button type="button" class="pairs" aria-pressed="false">并排看原图</button>
    </div>
    <div class="gallery-bar review-bar">
      <label><input type="checkbox" class="page-check">本页</label>
      <button class="select-filtered">全选筛选结果</button>
      <span class="selected-count"></span>
      <button class="clear-selection">清空</button>
      <div class="review-actions"></div>
      <select aria-label="批量方案"><option value="">选择方案</option></select>
      <button class="apply-preset">应用方案</button>
    </div>
    <details hidden><summary></summary><div></div></details>
    <div class="gallery-grid"></div>
    <div class="gallery-pages"><button type="button">上一页</button><span></span><button type="button">下一页</button></div>
  `;
  const sample = dialog.querySelector(".sample");
  const pairs = dialog.querySelector(".pairs");
  const originals = new Set();
  let snapshot = null;
  function clearCards() {
    for (const url of originals) URL.revokeObjectURL(url);
    originals.clear();
    cards.clear();
  }
  const [close, check] = dialog.querySelectorAll("button");
  const [prev, next] = dialog.querySelectorAll(".gallery-pages button");
  const [state, preset] = dialog.querySelectorAll("select");
  const query = dialog.querySelector("[type=search]");
  const selectPage = dialog.querySelector(".page-check");
  const selectFiltered = dialog.querySelector(".select-filtered");
  const clear = dialog.querySelector(".clear-selection");
  const apply = dialog.querySelector(".apply-preset");
  for (const name of presetNames) preset.add(new Option(name, name));
  preset.hidden = apply.hidden = !presetNames.length || !applyPreset;
  for (const [key, text] of Object.entries(statuses))
    state.add(new Option(text, key));
  const actions = dialog.querySelector(".review-actions");
  const compare = document.createElement("dialog");
  compare.className = "pic-compare";
  compare.setAttribute("aria-label", "原图与成品对比");
  compare.innerHTML = `<div class="compare-top"><strong></strong><button>关闭对比</button></div>
    <div class="compare-pair"><div>原图<img alt="原图"></div><div>处理后<div class="compare-result"></div></div></div>
    <div class="compare-notes"></div>
    <div class="compare-top"><button>← 上一张</button><div class="review-actions"></div><button>下一张 →</button></div>`;
  const [dismiss, back, forward] = compare.querySelectorAll("button");
  const resultPane = compare.querySelector(".compare-result");
  const notes = compare.querySelector(".compare-notes");
  function clearCompare() {
    if (originalURL) URL.revokeObjectURL(originalURL);
    originalURL = null;
    request = compareItem = null;
    resultPane.replaceChildren();
    compare.querySelector("img").removeAttribute("src");
  }
  function inspect(item) {
    if (!item) return;
    clearCompare();
    compareItem = item;
    compare.querySelector("strong").textContent =
      item.p.files[item.i].name +
      " · " +
      (item.name || "默认方案") +
      " · " +
      statuses[status(item)];
    const index = subset.indexOf(item);
    back.disabled = index <= 0;
    forward.disabled = index >= subset.length - 1;
    originalURL = URL.createObjectURL(item.p.files[item.i]);
    compare.querySelector("img").src = originalURL;
    notes.textContent = "";
    resultPane.textContent = "正在生成对比图…";
    if (!compare.open) compare.showModal();
    request = { item };
    pump();
  }
  dismiss.onclick = () => compare.close();
  compare.onclose = () => {
    clearCompare();
    pump();
  };
  back.onclick = () => inspect(subset[subset.indexOf(compareItem) - 1]);
  forward.onclick = () => inspect(subset[subset.indexOf(compareItem) + 1]);
  function setReview(value) {
    if (compare.open) {
      const item = compareItem;
      const following = subset[subset.indexOf(item) + 1];
      mark(item, value);
      selected.delete(item);
      update();
      if (following && subset.includes(following)) inspect(following);
      else compare.close();
    } else {
      for (const item of selected) mark(item, value);
      selected.clear();
      update();
    }
    pump();
  }
  for (const [key, value] of Object.entries(shortcuts)) {
    for (const target of [actions, compare.querySelector(".review-actions")]) {
      const button = document.createElement("button");
      button.textContent =
        {
          pending: "待审",
          approved: "通过",
          rejected: "驳回",
          excluded: "排除",
        }[value] +
        " " +
        key.toUpperCase();
      button.dataset.review = value;
      button.onclick = () => setReview(value);
      target.append(button);
    }
  }
  function keys(e) {
    if (
      e.altKey ||
      e.ctrlKey ||
      e.metaKey ||
      e.target.matches("select,input[type=search]")
    )
      return;
    const value = shortcuts[e.key.toLowerCase()];
    if (e.key === "ArrowLeft") (compare.open ? back : prev).click();
    else if (e.key === "ArrowRight") (compare.open ? forward : next).click();
    else if (value && (compare.open || selected.size)) {
      if (!e.repeat) setReview(value);
    } else return;
    e.preventDefault();
  }
  compare.onkeydown = dialog.onkeydown = keys;
  selectPage.onchange = () => {
    for (const item of cards.keys())
      selectPage.checked ? selected.add(item) : selected.delete(item);
    update();
  };
  selectFiltered.onclick = () => {
    for (const item of subset) selected.add(item);
    update();
  };
  clear.onclick = () => {
    selected.clear();
    update();
  };
  preset.onchange = () => update();
  apply.onclick = () => {
    const chosen = Array.from(selected);
    if (!chosen.length || !preset.value) return;
    applyPreset(chosen, preset.value);
    for (const item of chosen) {
      mark(item, "pending");
      revisions.set(item, (revisions.get(item) || 0) + 1);
      results.delete(item);
    }
    selected.clear();
    clearCards();
    navigate(page);
  };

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
    const wrap = document.createElement("div");
    wrap.className = "review-card";
    wrap.innerHTML =
      '<div class="review-row"><label><input type="checkbox"><span></span></label><button>对比</button></div>';
    const pick = wrap.querySelector("input");
    pick.setAttribute("aria-label", "选择 " + item.p.files[item.i].name);
    pick.onchange = () => {
      pick.checked ? selected.add(item) : selected.delete(item);
      update();
    };
    wrap.querySelector("button").onclick = () => inspect(item);
    const card = document.createElement("button");
    wrap.append(card);
    card.type = "button";
    card.innerHTML = `<span class="gallery-box"></span><strong></strong><span class="gallery-rule"></span><span class="gallery-note"></span>`;
    const file = item.p.files[item.i].name;
    const rule = item.p.data.SKU + " · " + (item.name || "默认方案");
    if (grid.classList.contains("paired")) {
      const original = document.createElement("span");
      original.className = "gallery-source";
      const image = new Image();
      image.alt = "原图";
      image.loading = "lazy";
      image.decoding = "async";
      const url = URL.createObjectURL(item.p.files[item.i]);
      originals.add(url);
      image.src = url;
      original.append(image);
      card.prepend(original);
    }
    card.title = file + " · " + rule;
    card.querySelector("strong").textContent = file;
    card.querySelector(".gallery-rule").textContent = rule;
    card.onclick = () => {
      dialog.close();
      edit(item);
    };
    fill(card, item);
    return wrap;
  }
  function update() {
    const issues = items.filter((item) => results.get(item)?.warnings.length);
    const term = query.value.trim().toLowerCase();
    subset = (filter.checked ? issues : items).filter(
      (item) =>
        (!state.value || status(item) === state.value) &&
        (!term ||
          [item.name, item.p.data.SKU, item.p.files[item.i].name]
            .join(" ")
            .toLowerCase()
            .includes(term)),
    );

    const total = subset.length;
    if (snapshot) subset = subset.filter((item) => snapshot.has(item));
    const inScope = new Set(subset);
    for (const item of selected) if (!inScope.has(item)) selected.delete(item);
    sample.setAttribute("aria-pressed", String(!!snapshot));
    sample.textContent = snapshot
      ? "退出抽检"
      : "抽检 " + Math.min(10, total) + " 张";
    sample.disabled = !snapshot && !total;
    selectFiltered.textContent = snapshot ? "全选抽检图片" : "全选筛选结果";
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
    pageLabel.textContent = snapshot
      ? `抽检中 · 当前 ${subset.length} 张`
      : `${page + 1} / ${pages}`;
    prev.disabled = !page;
    next.disabled = page + 1 >= pages;
    if (!visible.length) {
      clearCards();
      grid.textContent = snapshot
        ? "当前抽检已无符合条件的图片，请退出抽检查看其余商品"
        : state.value || term
          ? "当前筛选条件下没有图片"
          : !items.length
            ? "没有可预览的图片"
            : check.disabled
              ? "未发现异常"
              : "已检查的图片暂无异常，可继续检查全部。";
    } else if (
      visible.length !== cards.size ||
      visible.some((item) => !cards.has(item))
    ) {
      clearCards();
      for (const item of visible) cards.set(item, makeCard(item));
      grid.replaceChildren(...cards.values());
    }
    let count = 0;
    for (const [item, card] of cards) {
      const on = selected.has(item);
      if (on) count++;
      card.querySelector("input").checked = on;
      card.classList.toggle("picked", on);
      card.dataset.status = status(item);
      card.querySelector(".review-row span").textContent =
        statuses[status(item)];
    }
    selectPage.checked = count > 0 && count === cards.size;
    selectPage.indeterminate = count > 0 && count < cards.size;
    selectPage.disabled = !cards.size;
    selectFiltered.disabled = !subset.length;
    clear.disabled = !selected.size;
    for (const button of actions.children) button.disabled = !selected.size;
    apply.disabled = !selected.size || !preset.value;
    dialog.querySelector(".selected-count").textContent =
      "已选 " + selected.size + " / " + subset.length + " 张";
  }
  async function pump() {
    if (busy || !dialog.open || (!request && (paused || compare.open))) return;
    const inspectRequest = request;
    request = null;
    const item =
      inspectRequest?.item ||
      Array.from(cards.keys()).find((it) => !results.has(it)) ||
      (all && items.find((it) => !results.has(it)));
    if (!item) return;
    busy = true;
    const revision = revisions.get(item);
    const box = cards.get(item)?.querySelector(".gallery-box");
    if (box && !results.has(item)) box.textContent = "正在处理…";
    let canvas, result;
    try {
      const rendered = await render(item);
      canvas = rendered.canvas;
      if (!dialog.open) return;
      result = { src: thumbnail(canvas), warnings: rendered.warnings || [] };
      if (inspectRequest && compare.open && compareItem === item && !request) {
        resultPane.replaceChildren(canvas);
        canvas = null;
        notes.textContent = result.warnings.join(" · ");
      }
    } catch (err) {
      result = { warnings: [err?.message || "图片无法处理"] };
      if (inspectRequest && compare.open && compareItem === item && !request)
        resultPane.textContent = result.warnings[0];
    } finally {
      if (canvas) canvas.width = 0;
      busy = false;
    }
    if (!dialog.open) return;
    if (revisions.get(item) !== revision) {
      setTimeout(pump, 0);
      return;
    }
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
  sample.onclick = () => {
    snapshot = snapshot ? null : new Set(representative(subset));
    selected.clear();
    navigate(0);
  };
  pairs.onclick = () => {
    const on = grid.classList.toggle("paired");
    pairs.setAttribute("aria-pressed", String(on));
    pairs.textContent = on ? "仅看成品" : "并排看原图";
    clearCards();
    update();
    pump();
  };
  filter.onchange =
    state.onchange =
    query.oninput =
      () => {
        snapshot = null;
        selected.clear();
        navigate(0);
      };
  close.onclick = () => dialog.close();
  dialog.onclose = () => {
    if (compare.open) compare.close();
    clearCompare();
    compare.remove();
    results.clear();
    clearCards();
    dialog.remove();
  };
  document.body.append(dialog, compare);
  dialog.showModal();
  navigate(0);
  return dialog;
}
