import {
  fields,
  detectColumns,
  detectHeader,
  hasIdentifier,
  planMatch,
  finishMatch,
} from "./match.js";

const storageKey = (header) => "picstudio.columns.v1:" + JSON.stringify(header);
function savedMapping(header) {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey(header)));
    if (
      saved &&
      fields.every(
        (field) =>
          Number.isInteger(saved[field]) &&
          saved[field] >= -1 &&
          saved[field] < header.length,
      ) &&
      hasIdentifier(saved)
    )
      return saved;
  } catch {
    /* Local storage is optional. */
  }
}
function mappingFor(header) {
  return savedMapping(header) ?? detectColumns(header);
}

export async function importProducts(rows, files, advanced = false) {
  if (!rows?.length) throw Error("工作表为空");
  let start = rows.slice(0, 20).findIndex((row) => savedMapping(row));
  if (start < 0) start = detectHeader(rows);
  let mapping = mappingFor(rows[start]);
  if (!advanced && hasIdentifier(mapping))
    return finishMatch(planMatch(rows.slice(start), files, mapping));

  const dialog = document.createElement("dialog");
  dialog.style.cssText = "width:min(740px,94vw);padding:20px";
  dialog.innerHTML = `
    <form method="dialog"><button style="float:right">取消</button></form>
    <h2 style="margin-top:0">核对商品与图片</h2>
    <label>表头行<select aria-label="表头行"></select></label>
    <div data-columns style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px;margin:10px 0"></div>
    <small style="display:block">选项展示列名和样例。请至少指定一个编号或文件夹列。更改列会重置手动分配。</small>
    <label style="margin:10px 0"><input type="checkbox" checked>在此浏览器记住相同表头的列设置</label>
    <strong role="status"></strong>
    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:10px 0">
      <select aria-label="筛选图片"><option>冲突和未匹配</option><option>全部图片</option></select>
      <button type="button">上一页</button><span></span><button type="button">下一页</button>
    </div>
    <div data-images style="max-height:32vh;overflow:auto"></div>
    <div style="display:flex;align-items:center;gap:10px;margin-top:14px;flex-wrap:wrap">
      <small style="flex:1">冲突和未匹配图片可手动选择商品。未分配的图片会跳过，并列入异常。</small>
      <button class="blue" type="button">确认导入</button>
    </div>`;
  const [header, filter] = dialog.querySelectorAll("select");
  const [prev, next, confirm] = dialog.querySelectorAll("button[type=button]");
  const remember = dialog.querySelector("input");
  const columns = dialog.querySelector("[data-columns]"),
    summary = dialog.querySelector("strong"),
    images = dialog.querySelector("[data-images]");
  let plan,
    page = 0,
    urls = [],
    result = null;
  const release = () => {
    urls.forEach((u) => URL.revokeObjectURL(u));
    urls = [];
  };
  function summarize() {
    const { products, errors } = finishMatch(plan);
    const count = products.reduce((n, p) => n + p.files.length, 0);
    summary.textContent = hasIdentifier(mapping)
      ? `可导入 ${products.length} / ${plan.products.length} 款 · ${count} / ${plan.entries.length} 张图片 · ${errors.length} 项异常`
      : "请选择 SKU、货号或文件夹名称列";
    summary.title = errors.slice(0, 10).join("\n");
    confirm.disabled = !products.length;
  }

  function render() {
    release();
    images.replaceChildren();
    const items = filter.selectedIndex
      ? plan.entries
      : plan.entries.filter((entry) => entry.hits.length !== 1);
    const size = 12,
      pages = Math.max(1, Math.ceil(items.length / size));
    prev.disabled = page === 0;
    next.disabled = page >= pages - 1;
    dialog.querySelector("span").textContent = `${page + 1} / ${pages}`;
    if (!items.length)
      images.textContent = plan.entries.length
        ? "没有冲突或未匹配的图片，可切换至全部图片核对。"
        : "请确认目录中有 JPG、PNG 或 WebP 图片。";
    for (const entry of items.slice(page * size, (page + 1) * size)) {
      const { file, hits } = entry;
      const row = document.createElement("div");
      row.style.cssText =
        "display:grid;grid-template-columns:50px 1fr minmax(0,46%);gap:8px;align-items:center;border-top:1px solid #e5e8ef;padding:6px 0";
      const img = new Image();
      img.src = URL.createObjectURL(file);
      urls.push(img.src);
      img.loading = "lazy";
      const name = document.createElement("div");
      name.style.cssText = "font-size:12px;overflow-wrap:anywhere";
      name.textContent =
        (hits.length > 1 ? "冲突 · " : !hits.length ? "未匹配 · " : "") +
        (file.webkitRelativePath || file.name);
      const select = document.createElement("select");
      select.setAttribute("aria-label", "分配 " + file.name);
      select.add(new Option("跳过", "-1"));
      const candidates = new Set(hits);
      for (const i of new Set([...hits, ...plan.products.keys()])) {
        const p = plan.products[i];
        select.add(
          new Option(
            `${candidates.has(i) ? "候选 · " : ""}${p.data.SKU} ${p.data.商品名称 || ""}（第 ${p.row + start} 行）`,
            String(i),
          ),
        );
      }
      select.value = String(entry.selected);
      select.onchange = () => {
        entry.selected = Number(select.value);
        summarize();
      };
      row.append(img, name, select);
      images.append(row);
    }
    images.scrollTop = 0;
  }
  function preview() {
    page = 0;
    plan = hasIdentifier(mapping)
      ? planMatch(rows.slice(start), files, mapping)
      : { products: [], errors: [], entries: [] };
    filter.selectedIndex = plan.entries.some((entry) => entry.hits.length !== 1)
      ? 0
      : 1;
    summarize();
    render();
    if (!hasIdentifier(mapping))
      images.textContent = "指定列后即可查看匹配结果。";
  }

  function buildColumns() {
    columns.replaceChildren();
    for (const field of fields) {
      const label = document.createElement("label");
      label.style.minWidth = "0";
      label.textContent = field;
      const select = document.createElement("select");
      select.setAttribute("aria-label", field);
      select.add(new Option("不映射", "-1"));
      rows[start].forEach((key, i) => {
        const sample = rows[start + 1]?.[i] ?? "";
        select.add(
          new Option(`${i + 1}. ${key || "无标题"} · ${sample}`, String(i)),
        );
      });
      select.value = String(mapping[field]);
      select.onchange = () => {
        mapping[field] = Number(select.value);
        preview();
      };
      label.append(select);
      columns.append(label);
    }
    preview();
  }
  rows
    .slice(0, 20)
    .forEach((row, i) =>
      header.add(
        new Option(
          `第 ${i + 1} 行 · ${row.filter(Boolean).slice(0, 5).join(" / ")}`,
          String(i),
        ),
      ),
    );
  header.value = String(start);
  header.onchange = () => {
    start = Number(header.value);
    mapping = mappingFor(rows[start]);
    buildColumns();
  };
  prev.onclick = () => {
    page--;
    render();
  };
  next.onclick = () => {
    page++;
    render();
  };
  filter.onchange = () => {
    page = 0;
    render();
  };
  confirm.onclick = () => {
    result = finishMatch(plan);
    try {
      const key = storageKey(rows[start]);
      if (remember.checked) localStorage.setItem(key, JSON.stringify(mapping));
      else localStorage.removeItem(key);
    } catch {
      alert("列设置无法保存在此浏览器，本次导入仍然有效。");
    }
    dialog.close();
  };
  try {
    buildColumns();
    document.body.append(dialog);
    dialog.showModal();
    await new Promise((resolve) =>
      dialog.addEventListener("close", resolve, { once: true }),
    );
    return result;
  } finally {
    release();
    dialog.remove();
  }
}
