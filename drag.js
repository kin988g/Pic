import { snap } from "./layout.js";
const layers = ["logo", "text", "subject"];

function normalize(value) {
  return Object.fromEntries(
    layers.map((key) => [
      key,
      [0, 1].map((i) => {
        const n = value?.[key]?.[i];
        return Number.isFinite(n) ? Math.max(-1, Math.min(1, n)) : 0;
      }),
    ]),
  );
}

// Keep pointer capture on the stage because each preview replaces its canvas.
export function setupDrag(container, stage, refresh) {
  container.innerHTML = `<details class="panel-group">
    <summary>位置偏移 <small data-drag-badge>居中</small></summary>
    <div class="panel-body">
      <label>图层
        <select aria-label="移动图层">
          <option value="">自动选择</option>
          <option value="subject">商品</option>
          <option value="text">文字</option>
          <option value="logo">Logo</option>
        </select>
        <button type="button">复位</button>
      </label>
      <div class="drag-numeric"><label>X <input aria-label="水平偏移" type="number" min="-100" max="100" step="0.1">%</label><label>Y <input aria-label="垂直偏移" type="number" min="-100" max="100" step="0.1">%</label></div>
    </div>
  </details>`;
  const dragBadge = container.querySelector("[data-drag-badge]");
  const select = container.querySelector("select");
  const reset = container.querySelector("button");
  const guide = document.createElement("div");
  guide.style.cssText =
    "position:absolute;pointer-events:none;border:1.5px dashed var(--blue,#405cf4);background:#405cf414";
  let offsets = normalize(),
    gesture;
  const names = { subject: "商品", text: "文字", logo: "Logo" };

  const inputs = container.querySelectorAll("input");
  function sync() {
    const active = select.value || "subject";
    inputs.forEach((input, i) => {
      if (input !== document.activeElement)
        input.value = Number((offsets[active][i] * 100).toFixed(1));
    });
    if (dragBadge) {
      const moved = layers.some(
        (k) => Math.abs(offsets[k][0]) > 0.001 || Math.abs(offsets[k][1]) > 0.001,
      );
      dragBadge.textContent = moved ? "已微调" : "默认";
    }
  }
  inputs.forEach((input, i) => {
    input.oninput = () => {
      if (!Number.isFinite(input.valueAsNumber)) return;
      offsets[select.value || "subject"][i] = Math.max(
        -1,
        Math.min(1, input.valueAsNumber / 100),
      );
      refresh();
    };
    input.onblur = sync;
  });
  select.onchange = () => {
    const canvas = stage.querySelector("canvas");
    if (canvas) canvas.dataset.dragLayer = select.value;
    sync();
  };
  sync();
  function clear() {
    guide.remove();
    gesture = undefined;
  }
  function set(value) {
    clear();
    offsets = normalize(value);
    sync();
  }
  function bind(canvas, boxes = {}) {
    clear();
    const available = layers.filter((key) => boxes[key]);
    for (const option of select.options) {
      option.disabled = !!option.value && !boxes[option.value];
    }
    if (!boxes[select.value]) select.value = "";
    canvas.dataset.dragLayer = select.value;
    sync();
    if (!available.length) return;
    Object.assign(canvas.style, { cursor: "move", touchAction: "none" });
    canvas.onpointerdown = (event) => {
      if (gesture || !event.isPrimary || event.button !== 0) return;
      const rect = canvas.getBoundingClientRect();
      const x = event.clientX - rect.left,
        y = event.clientY - rect.top;
      const sx = rect.width / canvas.width,
        sy = rect.height / canvas.height;
      const key =
        select.value ||
        available.find((layer) => {
          const [l, t, w, h] = boxes[layer];
          return (
            x >= l * sx && x <= (l + w) * sx && y >= t * sy && y <= (t + h) * sy
          );
        });
      if (!key) return;
      event.preventDefault();
      stage.setPointerCapture(event.pointerId);
      const [l, t, w, h] = boxes[key];
      gesture = {
        key,
        id: event.pointerId,
        rect,
        x,
        y,
        l: l * sx,
        t: t * sy,
        w: w * sx,
        h: h * sy,
        start: offsets[key],
      };
      stage.append(guide);
      move(event);
    };
  }
  function move(event) {
    if (event.pointerId !== gesture?.id) return;
    const g = gesture;
    const { left, top, width, height } = g.rect;
    // Retain at least a small handle within the canvas after moving.
    function clamp(delta, origin, size, limit) {
      const handle = Math.min(14, size);
      return Math.min(
        limit - handle - origin,
        Math.max(handle - size - origin, delta),
      );
    }
    function aligned(delta, origin, size, viewport) {
      const center = origin + size / 2;
      const result = snap(
        (center + delta) / viewport,
        size / viewport,
        viewport,
        event.altKey,
      );
      return clamp(result * viewport - center, origin, size, viewport);
    }
    const dx = aligned(event.clientX - left - g.x, g.l, g.w, width);
    const dy = aligned(event.clientY - top - g.y, g.t, g.h, height);
    g.next = [g.start[0] + dx / width, g.start[1] + dy / height];
    const stageRect = stage.getBoundingClientRect();
    const l = Math.max(0, g.l + dx),
      t = Math.max(0, g.t + dy);
    Object.assign(guide.style, {
      left: left - stageRect.left + stage.scrollLeft + l + "px",
      top: top - stageRect.top + stage.scrollTop + t + "px",
      width: Math.min(width, g.l + dx + g.w) - l + "px",
      height: Math.min(height, g.t + dy + g.h) - t + "px",
      color: "var(--blue)",
      fontSize: "12px",
      overflow: "hidden",
    });
    guide.textContent = names[g.key];
  }
  stage.addEventListener("pointermove", move);
  stage.addEventListener("pointerup", (event) => {
    if (event.pointerId !== gesture?.id) return;
    move(event);
    if (
      event.clientX - gesture.rect.left !== gesture.x ||
      event.clientY - gesture.rect.top !== gesture.y
    )
      offsets[gesture.key] = gesture.next;
    sync();
    clear();
    refresh();
  });
  for (const type of ["pointercancel", "lostpointercapture"]) {
    stage.addEventListener(type, (event) => {
      if (event.pointerId === gesture?.id) clear();
    });
  }
  reset.onclick = () => {
    set(select.value ? { ...offsets, [select.value]: [0, 0] } : undefined);
    refresh();
  };
  return { get: () => normalize(offsets), set, bind };
}
