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
  container.innerHTML = `
    <strong>拖拽排版</strong>
    <label>移动图层
      <select aria-label="移动图层">
        <option value="">自动选择</option>
        <option value="subject">商品</option>
        <option value="text">文字</option>
        <option value="logo">Logo</option>
      </select>
      <button type="button">复位</button>
    </label>
    <small>直接拖动画布中的图层。重叠时可指定图层，复位作用于当前选项。</small>`;
  const select = container.querySelector("select");
  const reset = container.querySelector("button");
  const guide = document.createElement("div");
  guide.style.cssText =
    "position:absolute;pointer-events:none;border:1.5px dashed var(--blue,#405cf4);background:#405cf414";
  let offsets = normalize(),
    gesture;
  const names = { subject: "商品", text: "文字", logo: "Logo" };

  function clear() {
    guide.remove();
    gesture = undefined;
  }
  function set(value) {
    clear();
    offsets = normalize(value);
  }
  function bind(canvas, boxes = {}) {
    clear();
    const available = layers.filter((key) => boxes[key]);
    for (const option of select.options) {
      option.disabled = !!option.value && !boxes[option.value];
    }
    if (!boxes[select.value]) select.value = "";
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
    const dx = clamp(event.clientX - left - g.x, g.l, g.w, width);
    const dy = clamp(event.clientY - top - g.y, g.t, g.h, height);
    g.next = [g.start[0] + dx / width, g.start[1] + dy / height];
    const stageRect = stage.getBoundingClientRect();
    const l = Math.max(0, g.l + dx),
      t = Math.max(0, g.t + dy);
    Object.assign(guide.style, {
      left: left - stageRect.left + l + "px",
      top: top - stageRect.top + t + "px",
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
    offsets[gesture.key] = gesture.next;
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
