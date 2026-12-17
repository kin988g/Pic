const names = { text: "文字", shape: "形状", image: "图片" };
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
      x: fraction(item.x, 0.5),
      y: fraction(item.y, 0.5),
      width: fraction(item.width, item.type === "text" ? 0.9 : 0.3, 0.02),
      height: fraction(item.height, 0.15, 0.02),
      font: fraction(item.font, 0.05, 0.01, 0.25),
      opacity: fraction(item.opacity, 1),
      color:
        typeof item.color === "string" && /^#[a-f\d]{6}$/i.test(item.color)
          ? item.color
          : item.type === "shape"
            ? "#405cf4"
            : "#20283a",
      shape: item.shape === "ellipse" ? "ellipse" : "rect",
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
    let w = l.width * s,
      h = l.height * s;
    ctx.save();
    try {
      ctx.globalAlpha = l.opacity;
      ctx.fillStyle = l.color;
      if (l.type === "text") {
        const text = expand(l.text);
        if (!text) continue;
        ctx.font = "bold " + s * l.font + "px sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(text, x, y, w);
        w = Math.min(w, ctx.measureText(text).width);
        h = s * l.font * 1.2;
      } else if (l.type === "image") {
        const img = await image(l.src);
        h = (w * img.height) / img.width;
        ctx.drawImage(img, x - w / 2, y - h / 2, w, h);
      } else if (l.shape === "ellipse") {
        ctx.beginPath();
        ctx.ellipse(x, y, w / 2, h / 2, 0, 0, Math.PI * 2);
        ctx.fill();
      } else ctx.fillRect(x - w / 2, y - h / 2, w, h);
      boxes["extra" + i] = [x - w / 2, y - h / 2, w, h];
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
 <small>列表顶部在最前。拖动图层可调整位置。</small>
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
 <button type="button">删除</button></div>`;
      const [toggle, up, down, del] = card.querySelectorAll("button");
      toggle.onclick = () => {
        l.visible = !l.visible;
        commit(i);
      };
      del.onclick = () => {
        items.splice(i, 1);
        commit();
      };
      up.disabled = i === items.length - 1;
      down.disabled = i === 0;
      const reorder = (j) => {
        items.splice(i, 1);
        items.splice(j, 0, l);
        commit(j);
      };
      up.onclick = () => reorder(i + 1);
      down.onclick = () => reorder(i - 1);
      function field(name, key, type = "range", min = 2, max = 100) {
        const label = document.createElement("label");
        label.textContent = name;
        const input = document.createElement(
          type === "select" ? "select" : "input",
        );
        if (type === "select") {
          input.add(new Option("矩形", "rect"));
          input.add(new Option("椭圆", "ellipse"));
        } else input.type = type;
        const range = type === "range";
        input.min = min;
        input.max = max;
        input.value = range ? Math.round(l[key] * 100) : l[key];
        input.oninput = (e) => {
          e.stopPropagation();
          l[key] = range ? Number(input.value) / 100 : input.value;
          refresh();
        };
        label.append(input);
        card.append(label);
      }
      if (l.type === "text") {
        field("文案", "text", "text");
        card.insertAdjacentHTML(
          "beforeend",
          "<small>用 {SKU} 或 {表头名称} 引用 Excel</small>",
        );
        field("字号", "font", "range", 1, 25);
      }
      if (l.type === "shape") {
        field("样式", "shape", "select");
        field("高度", "height");
      }
      if (l.type !== "image") field("颜色", "color", "color");
      field(l.type === "text" ? "最大宽度" : "宽度", "width");
      field("不透明度", "opacity", "range", 0);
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
        if (!e.isPrimary || e.button !== 0) return;
        const rect = canvas.getBoundingClientRect();
        const x = ((e.clientX - rect.left) / rect.width) * canvas.width,
          y = ((e.clientY - rect.top) / rect.height) * canvas.height;
        for (let i = items.length - 1; i >= 0; i--) {
          const box = boxes["extra" + i];
          if (!box) continue;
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
            const nx = clamp(l.x + (ev.clientX - e.clientX) / rect.width);
            const ny = clamp(l.y + (ev.clientY - e.clientY) / rect.height);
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
