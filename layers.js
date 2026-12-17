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

const names = { text: "文字", shape: "形状", image: "图片" };
const aligns = new Set(["left", "center", "right"]);
const weights = new Set(["400", "600", "700", "900"]);
const clamp = (n, min = 0, max = 1) => Math.max(min, Math.min(max, n));
const fraction = (v, f, min, max) =>
  Number.isFinite(v) ? clamp(v, min, max) : f;
const validImage = /^data:image\/(png|jpeg|webp);base64,/i;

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
      width: fraction(item.width, item.type === "text" ? 0.9 : 0.3, 0.02),
      height: fraction(item.height, 0.15, 0.001),
      font: fraction(item.font, 0.05, 0.01, 0.25),
      opacity: fraction(item.opacity, 1),
      color:
        typeof item.color === "string" && /^#[a-f\d]{6}$/i.test(item.color)
          ? item.color
          : item.type === "shape"
            ? "#405cf4"
            : "#20283a",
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
    }));
}

async function image(src) {
  if (!validImage.test(src)) throw Error("请重新选择图层图片");
  const img = new Image();
  img.src = src;
  await img.decode();
  return img;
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
 <div class="layer-row"><button type="button">＋文字</button><button type="button">＋图片</button><button type="button">＋形状</button></div>
 <input hidden type="file" accept="image/png,image/webp,image/jpeg">
 <small>列表顶部在最前。拖动时自动吸附边缘或中心，按住 Alt 可关闭吸附。</small>
 <span role="alert" hidden></span><div class="layer-list"></div>`;
  const list = container.querySelector(".layer-list");
  const [text, picture, shape] = container.querySelectorAll("button");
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
        } else {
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
      if (l.type === "shape") {
        field("样式", "shape", "select");
        field("高度", "height", "range", 0.1, 100);
      }
      if (l.type !== "image") field("颜色", "color", "color");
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
