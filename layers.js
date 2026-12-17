import { snap, drawLines, fitText } from "./layout.js";

export function drawTitle(ctx, s, d, text, place) {
  if (!text && !d.cover) return;
  const center = ({ 底部: 0.88, 顶部: 0.12, 居中: 0.5 }[d.pos] ?? 0.5) * s;
  const layout = fitText(ctx, text, (s * d.font) / 100, s * 0.94, s * 0.2);
  const w = Math.min(s * 0.94, layout.width),
    h = layout.height;
  const [left, top] = text
    ? place("text", (s - w) / 2, center - h / 2, w, h)
    : [0, center - h / 2 + (d.offset?.text?.[1] || 0) * s];
  if (d.cover) {
    ctx.fillStyle = d.bg;
    ctx.fillRect(0, top - layout.size * 0.2, s, h + layout.size * 0.4);
  }
  ctx.fillStyle = d.ink;
  drawLines(ctx, layout, left + w / 2, top + h / 2, s * 0.94);
}

const names = { text: "文字", shape: "形状", image: "图片", table: "参数表" };
const aligns = new Set(["left", "center", "right"]);
const weights = new Set(["400", "600", "700", "900"]);
const clamp = (n, min = 0, max = 1) => Math.max(min, Math.min(max, n));
const fraction = (v, f, min, max) =>
  Number.isFinite(v) ? clamp(v, min, max) : f;
const hexColor = (value, fallback) =>
  typeof value === "string" && /^#[a-f\d]{6}$/i.test(value) ? value : fallback;
const validImage = /^data:image\/(png|jpeg|webp);base64,/i;
const defaultTableRows = [
  "SKU | {SKU}",
  "Material | PA66",
  "Weight | 45g",
  "Package | 1 pc",
].join("\n");

function normalizeTableRows(rows) {
  if (typeof rows === "string") return rows;
  if (Array.isArray(rows)) {
    return rows
      .map((entry) => {
        if (typeof entry === "string") return entry;
        if (Array.isArray(entry)) {
          const [k = "", v = ""] = entry;
          return `${String(k ?? "").trim()} | ${String(v ?? "").trim()}`;
        }
        if (entry && typeof entry === "object") {
          const k = entry.key ?? entry.label ?? entry.name ?? entry.k ?? "";
          const v = entry.value ?? entry.val ?? entry.text ?? entry.v ?? "";
          return `${String(k ?? "").trim()} | ${String(v ?? "").trim()}`;
        }
        return "";
      })
      .filter((line) => line.trim())
      .join("\n");
  }
  return defaultTableRows;
}

export function parseTableRows(rows, expand = (s) => s, hideEmpty = true) {
  const fn = typeof expand === "function" ? expand : (s) => s;
  const raw =
    typeof rows === "string"
      ? rows
      : Array.isArray(rows)
        ? normalizeTableRows(rows)
        : "";
  const result = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let sepIndex = trimmed.search(/[|｜]/);
    if (sepIndex < 0) sepIndex = trimmed.search(/[:：]/);
    let rawKey, rawVal;
    if (sepIndex >= 0) {
      rawKey = trimmed.slice(0, sepIndex).trim();
      rawVal = trimmed.slice(sepIndex + 1).trim();
    } else {
      rawKey = trimmed;
      rawVal = "";
    }
    const key = String(fn(rawKey) ?? "").trim();
    const value = String(fn(rawVal) ?? "").trim();
    if (hideEmpty && !value) continue;
    if (!key && !value) continue;
    result.push({ key, value });
  }
  return result;
}

export function normalizeLayers(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => item && Object.hasOwn(names, item.type))
    .map((item) => ({
      type: item.type,
      visible: item.visible !== false,
      locked: item.locked === true,
      rotation: fraction(item.rotation, 0, -180, 180),
      x: fraction(item.x, 0.5),
      y: fraction(item.y, 0.5),
      width: fraction(
        item.width,
        item.type === "table" ? 0.875 : item.type === "text" ? 0.9 : 0.3,
        0.02,
      ),
      height: fraction(item.height, 0.15, 0.001),
      font: fraction(
        item.font,
        item.type === "table" ? 0.029 : 0.05,
        0.01,
        0.25,
      ),
      opacity: fraction(item.opacity, 1),
      color: hexColor(
        item.color,
        item.type === "shape"
          ? "#405cf4"
          : item.type === "table"
            ? "#1c1f23"
            : "#20283a",
      ),
      shape: item.shape === "ellipse" ? "ellipse" : "rect",
      align: aligns.has(item.align) ? item.align : "center",
      weight: weights.has(String(item.weight)) ? String(item.weight) : "700",
      text: typeof item.text === "string" ? item.text : "{SKU}",
      src:
        item.type === "image" &&
        typeof item.src === "string" &&
        validImage.test(item.src)
          ? item.src
          : "",
      ...(item.type === "table"
        ? {
            rows: normalizeTableRows(item.rows),
            rowHeight: fraction(item.rowHeight, 0.062, 0.03, 0.15),
            split: fraction(item.split, 0.33, 0.15, 0.6),
            valueColor: hexColor(item.valueColor, "#30343a"),
            lineColor: hexColor(item.lineColor, "#bcc2cc"),
            borderColor: hexColor(item.borderColor, "#666c76"),
            hideEmpty: item.hideEmpty !== false,
          }
        : {}),
    }));
}

async function image(src) {
  if (!validImage.test(src)) throw Error("请重新选择图层图片");
  const img = new Image();
  img.src = src;
  await img.decode();
  return img;
}

function estimateTextMetrics(text, fontPx, maxWidth, maxHeight) {
  const safeFont = Math.max(1, fontPx);
  const safeW = Math.max(1, maxWidth);
  function layout(size) {
    const paragraphs = String(text).split(/\r?\n/);
    let lineCount = 0;
    let widest = 0;
    for (const para of paragraphs) {
      let lineW = 0;
      for (const ch of para) {
        const cw =
          /[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch)
            ? size * 1.0
            : /\s/.test(ch)
              ? size * 0.35
              : size * 0.6;
        if (lineW > 0 && lineW + cw > safeW) {
          widest = Math.max(widest, lineW);
          lineCount++;
          lineW = cw;
        } else {
          lineW += cw;
        }
      }
      widest = Math.max(widest, lineW);
      lineCount++;
    }
    return {
      size,
      width: widest,
      height: Math.max(1, lineCount) * size * 1.2,
    };
  }
  let res = layout(safeFont);
  if (res.height > maxHeight || res.width > safeW) {
    let low = 1;
    let high = safeFont;
    for (let i = 0; i < 9; i++) {
      const mid = (low + high) / 2;
      const attempt = layout(mid);
      if (attempt.height > maxHeight || attempt.width > safeW) high = mid;
      else low = mid;
    }
    res = layout(low);
  }
  return res;
}

function measureTextBox(ctx, text, fontPx, maxW, maxH, weight) {
  if (ctx && typeof ctx.measureText === "function") {
    ctx.save?.();
    try {
      const layout = fitText(ctx, text, fontPx, maxW, maxH, weight);
      return {
        size: layout.size,
        width: Math.min(maxW, layout.width),
        height: layout.height,
      };
    } finally {
      ctx.restore?.();
    }
  }
  const est = estimateTextMetrics(text, fontPx, maxW, maxH);
  return {
    size: est.size,
    width: Math.min(maxW, est.width),
    height: est.height,
  };
}

// Measure the lowest bottom edge (in pixels) occupied by visible upper-canvas
// content (y < 0.6 and bottom < 0.75): text, shape, table layers (after
// collapsing empty rows), plus an optional top header title.
export function measureTopContentBottom(
  s,
  layers,
  expand = (str) => str,
  options = {},
) {
  if (!Number.isFinite(s) || s <= 0) return 0;
  const fn = typeof expand === "function" ? expand : (str) => str;
  const ctx = options?.ctx || null;
  const items = normalizeLayers(layers);
  let maxBottom = 0;

  for (const l of items) {
    if (!l.visible || !l.opacity) continue;
    if (l.type !== "text" && l.type !== "shape" && l.type !== "table") continue;
    if (l.y >= 0.6) continue;

    const y = l.y * s;
    let w = l.width * s;
    let h = l.height * s;

    if (l.type === "text") {
      const text = String(fn(l.text) ?? "");
      if (!text.trim()) continue;
      const box = measureTextBox(ctx, text, s * l.font, w, s * 0.5, l.weight);
      w = box.width;
      h = box.height;
    } else if (l.type === "table") {
      const visibleRows = parseTableRows(l.rows, fn, l.hideEmpty);
      if (!visibleRows.length) continue;
      const rowH = l.rowHeight * s;
      const borderH = (2 * s) / 1024;
      h = visibleRows.length * rowH + borderH;
    }

    const angle = (l.rotation * Math.PI) / 180;
    const rh = angle
      ? w * Math.abs(Math.sin(angle)) + h * Math.abs(Math.cos(angle))
      : h;
    const bottom = y + rh / 2;
    if (bottom < s * 0.75 && bottom > maxBottom) {
      maxBottom = bottom;
    }
  }

  const header = options?.header;
  if (header && header.pos === "顶部") {
    const hText = String(header.text ?? "");
    if (hText.trim() || header.cover) {
      const offsetY = Number.isFinite(header.offsetY) ? header.offsetY : 0;
      const centerFrac = 0.12 + offsetY;
      if (centerFrac < 0.6) {
        const fontPx =
          (s * (Number.isFinite(header.font) ? header.font : 5)) / 100;
        const box = measureTextBox(
          ctx,
          hText,
          fontPx,
          s * 0.94,
          s * 0.2,
          "bold",
        );
        const pad = header.cover ? box.size * 0.2 : 0;
        const bottom = centerFrac * s + box.height / 2 + pad;
        if (bottom < s * 0.75 && bottom > maxBottom) {
          maxBottom = bottom;
        }
      }
    }
  }

  return maxBottom;
}

export async function drawLayers(ctx, s, layers, expand, boxes = {}) {
  const items = normalizeLayers(layers);
  for (const [i, l] of items.entries()) {
    if (!l.visible || !l.opacity) continue;
    const x = l.x * s,
      y = l.y * s;
    let cx = x,
      w = l.width * s,
      h = l.height * s;
    ctx.save();
    try {
      const angle = (l.rotation * Math.PI) / 180;
      if (angle) {
        ctx.translate(x, y);
        ctx.rotate(angle);
        ctx.translate(-x, -y);
      }
      ctx.globalAlpha = l.opacity;
      ctx.fillStyle = l.color;
      if (l.type === "text") {
        const text = expand(l.text);
        if (!text) continue;
        const boxW = w;
        const layout = fitText(ctx, text, s * l.font, boxW, s * 0.5, l.weight);
        const anchorX =
          l.align === "left"
            ? x - boxW / 2
            : l.align === "right"
              ? x + boxW / 2
              : x;
        drawLines(ctx, layout, anchorX, y, boxW, l.align);
        w = Math.min(boxW, layout.width);
        h = layout.height;
        if (l.align === "left") cx = anchorX + w / 2;
        else if (l.align === "right") cx = anchorX - w / 2;
      } else if (l.type === "table") {
        const visibleRows = parseTableRows(l.rows, expand, l.hideEmpty);
        if (!visibleRows.length) continue;
        const rowH = l.rowHeight * s;
        h = visibleRows.length * rowH;
        const left = x - w / 2;
        const top = y - h / 2;
        const borderH = (2 * s) / 1024;
        const lineH = (1.5 * s) / 1024;
        const colGap = Math.min(w * 0.03, Math.max(1, s * 0.014));
        const keyMaxW = Math.max(1, w * l.split - colGap);
        const valX = left + w * l.split;
        const valMaxW = Math.max(1, w * (1 - l.split));
        const fontPx = s * l.font;
        const textMaxH = rowH * 0.82;

        ctx.fillStyle = l.borderColor;
        ctx.fillRect(left, top - borderH / 2, w, borderH);

        for (let idx = 0; idx < visibleRows.length; idx++) {
          const row = visibleRows[idx];
          const rowCenterY = top + (idx + 0.5) * rowH;
          const rowBottomY = top + (idx + 1) * rowH;
          if (row.key) {
            const keyLayout = fitText(
              ctx,
              row.key,
              fontPx,
              keyMaxW,
              textMaxH,
              "700",
            );
            ctx.fillStyle = l.color;
            drawLines(ctx, keyLayout, left, rowCenterY, keyMaxW, "left");
          }
          if (row.value) {
            const valLayout = fitText(
              ctx,
              row.value,
              fontPx,
              valMaxW,
              textMaxH,
              "600",
            );
            ctx.fillStyle = l.valueColor;
            drawLines(ctx, valLayout, valX, rowCenterY, valMaxW, "left");
          }
          const isLast = idx === visibleRows.length - 1;
          const dividerH = isLast ? borderH : lineH;
          ctx.fillStyle = isLast ? l.borderColor : l.lineColor;
          ctx.fillRect(left, rowBottomY - dividerH / 2, w, dividerH);
        }
      } else if (l.type === "image") {
        const img = await image(l.src);
        h = (w * img.height) / img.width;
        ctx.drawImage(img, x - w / 2, y - h / 2, w, h);
      } else if (l.shape === "ellipse") {
        ctx.beginPath();
        ctx.ellipse(x, y, w / 2, h / 2, 0, 0, Math.PI * 2);
        ctx.fill();
      } else ctx.fillRect(x - w / 2, y - h / 2, w, h);
      const a = Math.abs(Math.cos(angle)),
        b = Math.abs(Math.sin(angle));
      const rw = w * a + h * b,
        rh = w * b + h * a;
      boxes["extra" + i] = [cx - rw / 2, y - rh / 2, rw, rh];
    } finally {
      ctx.restore();
    }
  }
}

export function setupLayers(container, refresh) {
  let items = [];
  container.classList.add("extra-layers");
  container.innerHTML = `<strong>叠加图层</strong>
 <div class="layer-row"><button type="button">＋文字</button><button type="button">＋图片</button><button type="button">＋形状</button><button type="button">＋参数表</button></div>
 <input hidden type="file" accept="image/png,image/webp,image/jpeg">
 <small>列表顶部在最前。拖动时自动吸附边缘或中心，按住 Alt 可关闭吸附。</small>
 <span role="alert" hidden></span><div class="layer-list"></div>`;
  const list = container.querySelector(".layer-list");
  const [text, picture, shape, table] = container.querySelectorAll("button");
  const file = container.querySelector("input");
  const warning = container.querySelector("span");
  function update(open) {
    list.replaceChildren();
    for (let i = items.length - 1; i >= 0; i--) {
      const l = items[i];
      const card = document.createElement("details");
      card.open = i === open;
      card.innerHTML = `<summary>${i + 1} · ${names[l.type]}${l.visible ? "" : "（隐藏）"}</summary>
 <div class="layer-row">
 <button type="button">${l.visible ? "隐藏" : "显示"}</button>
 <button type="button" aria-label="上移一层">↑</button>
 <button type="button" aria-label="下移一层">↓</button>
 <button type="button">删除</button><button type="button">${l.locked ? "解锁" : "锁定"}</button><button type="button">复制</button></div>`;
      const [toggle, up, down, del, lock, copy] =
        card.querySelectorAll("button");
      lock.onclick = () => {
        l.locked = !l.locked;
        commit(i);
      };
      copy.onclick = () =>
        add({
          ...l,
          locked: false,
          x: clamp(l.x + 0.03),
          y: clamp(l.y + 0.03),
        });
      del.disabled = l.locked;
      toggle.onclick = () => {
        l.visible = !l.visible;
        commit(i);
      };
      del.onclick = () => {
        items.splice(i, 1);
        commit();
      };
      up.disabled = l.locked || i === items.length - 1;
      down.disabled = l.locked || i === 0;
      const reorder = (j) => {
        items.splice(i, 1);
        items.splice(j, 0, l);
        commit(j);
      };
      up.onclick = () => reorder(i + 1);
      down.onclick = () => reorder(i - 1);
      function field(name, key, type = "range", min = 2, max = 100, options) {
        const label = document.createElement("label");
        label.textContent = name;
        const input = document.createElement(
          type === "select" ? "select" : type === "text" ? "textarea" : "input",
        );
        if (type === "select") {
          for (const [text, value] of options || [
            ["矩形", "rect"],
            ["椭圆", "ellipse"],
          ])
            input.add(new Option(text, value));
        } else if (type !== "text") input.type = type;
        input.disabled = l.locked;
        const range = type === "range";
        input.min = min;
        input.max = max;
        label.append(input);
        if (range) {
          const scale = key === "rotation" ? 1 : 100;
          const number = document.createElement("input");
          number.type = "number";
          number.disabled = l.locked;
          number.min = min;
          number.max = max;
          number.step = input.step = "0.1";
          const unit = key === "rotation" ? "°" : "%";
          number.setAttribute("aria-label", name + unit);
          number.value = input.value = Number((l[key] * scale).toFixed(1));
          label.append(number, unit);
          function change(e) {
            e.stopPropagation();
            if (!Number.isFinite(this.valueAsNumber)) return;
            const value = clamp(this.valueAsNumber, min, max);
            if (this === number) input.value = value;
            else number.value = value;
            l[key] = value / scale;
            refresh();
          }
          input.oninput = number.oninput = change;
          number.onchange = () => (number.value = input.value);
        } else if (type === "checkbox") {
          input.checked = Boolean(l[key]);
          input.onchange = (e) => {
            e.stopPropagation();
            l[key] = input.checked;
            refresh();
          };
        } else {
          if (type === "text" && key === "rows") {
            input.rows = 5;
            input.placeholder = "项目 | 内容";
          }
          input.value = l[key];
          input.oninput = (e) => {
            e.stopPropagation();
            l[key] = input.value;
            refresh();
          };
        }
        card.append(label);
      }
      if (l.type === "text") {
        field("文案", "text", "text");
        card.insertAdjacentHTML(
          "beforeend",
          "<small>用 {SKU} 或 {表头名称} 引用 Excel</small>",
        );
        field("字号", "font", "range", 1, 25);
        field("对齐", "align", "select", 0, 0, [
          ["左对齐", "left"],
          ["居中", "center"],
          ["右对齐", "right"],
        ]);
        field("字重", "weight", "select", 0, 0, [
          ["常规", "400"],
          ["半粗", "600"],
          ["加粗", "700"],
          ["超粗", "900"],
        ]);
      }
      if (l.type === "table") {
        field("参数行", "rows", "text");
        card.insertAdjacentHTML(
          "beforeend",
          "<small>每行格式：项目 | 内容，支持 {材质}、{重量}、{尺寸}</small>",
        );
        field("空值自动隐藏该行", "hideEmpty", "checkbox");
        field("行高", "rowHeight", "range", 3, 15);
        field("左列宽比", "split", "range", 15, 60);
        field("字号", "font", "range", 1, 25);
        field("主文字色", "color", "color");
        field("内容色", "valueColor", "color");
        field("细线色", "lineColor", "color");
        field("边框色", "borderColor", "color");
      }
      if (l.type === "shape") {
        field("样式", "shape", "select");
        field("高度", "height", "range", 0.1, 100);
      }
      if (l.type !== "image" && l.type !== "table")
        field("颜色", "color", "color");
      field(l.type === "text" ? "最大宽度" : "宽度", "width");
      field("不透明度", "opacity", "range", 0);
      field("旋转", "rotation", "range", -180, 180);
      field("水平", "x", "range", 0);
      field("垂直", "y", "range", 0);
      list.append(card);
    }
  }
  function commit(i) {
    update(i);
    refresh();
  }
  function add(layer) {
    items.push(normalizeLayers([layer])[0]);
    commit(items.length - 1);
  }
  text.onclick = () => add({ type: "text" });
  shape.onclick = () => add({ type: "shape" });
  table.onclick = () => add({ type: "table" });
  picture.onclick = () => file.click();
  file.onchange = async () => {
    const target = items;
    const f = file.files[0];
    if (!f) return;
    file.value = "";
    warning.hidden = true;
    try {
      if (f.size > 2 * 1024 * 1024) throw Error();
      const src = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(f);
      });
      await image(src);
      if (target === items) add({ type: "image", src });
    } catch {
      warning.hidden = false;
      warning.textContent = "请选择 2 MB 以内的 PNG、JPEG 或 WebP 图片。";
    }
  };
  function bind(canvas, boxes = {}) {
    canvas.addEventListener(
      "pointerdown",
      (e) => {
        if (!e.isPrimary || e.button !== 0 || canvas.dataset.dragLayer) return;
        const rect = canvas.getBoundingClientRect();
        const x = ((e.clientX - rect.left) / rect.width) * canvas.width,
          y = ((e.clientY - rect.top) / rect.height) * canvas.height;
        for (let i = items.length - 1; i >= 0; i--) {
          const box = boxes["extra" + i];
          if (!box || items[i].locked) continue;
          const [left, top, w, h] = box;
          if (x < left || x > left + w || y < top || y > top + h) continue;
          e.stopImmediatePropagation();
          e.preventDefault();
          canvas.setPointerCapture(e.pointerId);
          const l = items[i],
            guide = document.createElement("div");
          guide.style.cssText = `position:fixed;pointer-events:none;outline:2px dashed #405cf4;background:#405cf415;left:${rect.left + (left * rect.width) / canvas.width}px;top:${rect.top + (top * rect.height) / canvas.height}px;width:${(w * rect.width) / canvas.width}px;height:${(h * rect.height) / canvas.height}px`;
          canvas.parentElement.append(guide);
          function move(ev) {
            const nx = clamp(
              snap(
                l.x + (ev.clientX - e.clientX) / rect.width,
                w / canvas.width,
                rect.width,
                ev.altKey,
              ),
            );
            const ny = clamp(
              snap(
                l.y + (ev.clientY - e.clientY) / rect.height,
                h / canvas.height,
                rect.height,
                ev.altKey,
              ),
            );
            guide.style.transform =
              "translate(" +
              (nx - l.x) * rect.width +
              "px," +
              (ny - l.y) * rect.height +
              "px)";
            return { x: nx, y: ny };
          }
          const events = new AbortController();
          function end(ev) {
            if (ev.pointerId !== e.pointerId) return;
            events.abort();
            guide.remove();
            if (ev.type === "pointerup" && l === items[i]) {
              if (ev.clientX !== e.clientX || ev.clientY !== e.clientY)
                Object.assign(l, move(ev));
              commit(i);
            }
          }
          canvas.addEventListener("pointermove", move, {
            signal: events.signal,
          });
          for (const name of [
            "pointercancel",
            "pointerup",
            "lostpointercapture",
          ])
            canvas.addEventListener(name, end, { signal: events.signal });
          break;
        }
      },
      true,
    );
  }
  return {
    get: () => normalizeLayers(items),
    set(value) {
      items = normalizeLayers(value);
      update();
    },
    bind,
  };
}
