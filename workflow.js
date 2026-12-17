const labels = {
  subject: "商品主体与抠图",
  ocr: "原图文字替换",
  text: "文字图层",
  logo: "品牌 Logo",
  layers: "附加图层",
};
const defaults = Object.keys(labels);

export function normalizeWorkflow(value) {
  if (!Array.isArray(value)) return [...defaults];
  const enabled = [...new Set(value.filter((id) => defaults.includes(id)))];
  // An explicitly empty sequence is a valid background-only export.
  return value.length && !enabled.length ? [...defaults] : enabled;
}

export function setupWorkflow(container, refresh) {
  container.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between">
      <strong>处理顺序</strong>
      <button type="button" style="padding:4px 8px">恢复默认顺序并启用</button>
    </div>
    <small>背景固定在最底层。勾选的步骤从上到下执行，后画的内容会覆盖前面重叠的区域。请先在「图层」中识别并勾选要替换的文字。</small>
    <div data-steps style="display:grid;gap:7px"></div>
    <small role="status" style="color:#99500a;background:#fff5e7"></small>`;

  const list = container.querySelector("[data-steps]");
  const notice = container.querySelector("[role=status]");
  const rows = new Map();

  function get() {
    return [...list.children]
      .filter((row) => row.querySelector("input").checked)
      .map((row) => row.dataset.step);
  }
  function update() {
    const enabled = get();
    let message = "";
    if (!enabled.length) message = "全部步骤已停用，仅导出背景。";
    else if (!enabled.includes("subject"))
      message = "主体已停用，成品中不会出现商品原图。";
    else if (
      enabled.includes("ocr") &&
      enabled.indexOf("ocr") < enabled.indexOf("subject")
    )
      message = "文字替换先于主体绘制，原图文字可能仍然可见。";
    else if (enabled[0] !== "subject")
      message = "主体可能遮住排在它之前的图层。";
    notice.hidden = !message;
    notice.textContent = message;
    [...list.children].forEach((row, i) => {
      row.querySelector("span").textContent = String(i + 1).padStart(2, "0");
      const [up, down] = row.querySelectorAll("button");
      up.disabled = i === 0;
      down.disabled = i === defaults.length - 1;
    });
  }

  let dragging;
  for (const id of defaults) {
    const row = document.createElement("div");
    row.dataset.step = id;
    row.draggable = true;
    row.ondragstart = (e) => {
      dragging = row;
      e.dataTransfer.setData("text/plain", id);
    };
    row.ondragend = () => {
      dragging = null;
    };
    row.ondragover = (e) => {
      if (dragging) e.preventDefault();
    };
    row.ondrop = (e) => {
      if (!dragging || dragging === row) return;
      e.preventDefault();
      const rect = row.getBoundingClientRect();
      list.insertBefore(
        dragging,
        e.clientY < rect.top + rect.height / 2 ? row : row.nextSibling,
      );
      dragging = null;
      update();
      refresh();
    };

    row.style.cssText = "display:flex;align-items:center;gap:6px";
    row.innerHTML = `
      <span style="color:#7a8497;font-variant-numeric:tabular-nums"></span>
      <label style="flex:1;cursor:pointer"><input type="checkbox">${labels[id]}</label>`;
    row.querySelector("input").onchange = () => {
      update();
      refresh();
    };
    for (const up of [true, false]) {
      const button = document.createElement("button");
      button.type = "button";
      button.style.padding = "3px 8px";
      button.textContent = up ? "↑" : "↓";
      button.title = (up ? "上移" : "下移") + labels[id];
      button.setAttribute("aria-label", button.title);
      button.onclick = () => {
        if (up) list.insertBefore(row, row.previousElementSibling);
        else list.insertBefore(row.nextElementSibling, row);
        update();
        (button.disabled
          ? row.querySelector("button:not(:disabled)")
          : button
        ).focus();
        refresh();
      };
      row.append(button);
    }
    rows.set(id, row);
  }

  function set(value) {
    const enabled = normalizeWorkflow(value);
    for (const id of new Set([...enabled, ...defaults])) {
      const row = rows.get(id);
      row.querySelector("input").checked = enabled.includes(id);
      list.append(row);
    }
    update();
  }

  container.querySelector("button").onclick = () => {
    set(defaults);
    refresh();
  };
  set(defaults);
  return { get, set };
}
