import "./mask.css";
import {
  applyMask,
  normalizeMask,
  paintStroke,
  pointLimit,
  strokeLimit,
} from "./mask-model.js";
export { applyMask, normalizeMask };

export async function editMask(original, processed, value) {
  if (!processed.width || !processed.height) throw Error("图片尺寸无效");
  const modal = document.createElement("dialog");
  modal.className = "pic-mask";
  modal.setAttribute("aria-label", "蒙版修复");
  modal.innerHTML = `
  <div class="pm-row"><strong>蒙版修复</strong><span class="pm-gap"></span>
    <button data-undo title="撤销 (Ctrl+Z)">撤销</button><button data-redo title="重做 (Ctrl+Y)">重做</button>
    <button data-reset>清空笔迹</button></div>
  <div class="pm-row">
    <button data-erase>擦除</button><button data-restore>恢复原图</button><button data-pan>平移</button>
    <label>笔径<input type="range" min="1" max="300" value="55" data-size><output></output></label>
    <label>羽化<input type="range" min="0" max="100" value="15" data-soft><output></output></label>
  </div>
  <div class="pm-view"><div class="pm-sheet"><canvas></canvas><div class="pm-ring" hidden></div></div></div>
  <div class="pm-row"><button data-minus aria-label="缩小">−</button><button data-fit title="适应窗口"></button>
    <button data-plus aria-label="放大">＋</button>
    <button data-compare>查看原图</button>
    <label>底色<select data-paper><option value="">透明网格</option><option value="#16202f">深色</option><option value="#fff">白色</option></select></label>
    <span class="pm-gap"></span><button data-cancel>取消</button><button data-save class="blue">应用修复</button>
  </div><output role="status"></output>`;
  const pick = (key) => modal.querySelector("[data-" + key + "]");
  const canvas = modal.querySelector("canvas"),
    view = modal.querySelector(".pm-view"),
    sheet = canvas.parentElement;
  const ring = modal.querySelector(".pm-ring"),
    status = modal.querySelector("[role=status]");
  const size = pick("size"),
    soft = pick("soft");
  const work = document.createElement("canvas"),
    scratch = document.createElement("canvas");
  const { width: w, height: h } = processed;
  canvas.width = work.width = w;
  canvas.height = work.height = h;
  const ctx = canvas.getContext("2d"),
    base = work.getContext("2d");
  let strokes = normalizeMask(value),
    tool = "erase",
    compare = false,
    zoom = 1,
    active = null,
    frame = 0;
  const undo = [],
    redo = [];
  let result = null;

  function draw() {
    cancelAnimationFrame(frame);
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(compare ? original : work, 0, 0, w, h);
    if (active?.stroke) paintStroke(ctx, original, active.stroke, scratch);
  }
  function update() {
    pick("undo").disabled = !undo.length;
    pick("redo").disabled = !redo.length;
    pick("reset").disabled = !strokes.length;
    pick("fit").textContent =
      zoom === 1 ? "适应窗口" : Math.round(zoom * 100) + "%";
    pick("minus").disabled = zoom === 1;
    pick("plus").disabled = zoom === 8;
    size.nextElementSibling.textContent =
      Math.max(1, Math.round((Math.min(w, h) * size.value) / 1000)) + " px";
    soft.nextElementSibling.textContent = soft.value + "%";
    for (const key of ["erase", "restore", "pan"])
      pick(key).setAttribute("aria-pressed", tool === key);
    pick("compare").textContent = compare ? "返回修复" : "查看原图";
    const pan = tool === "pan" || compare;
    canvas.style.cursor = pan ? "grab" : "crosshair";
    ring.hidden = true;
    status.textContent = compare
      ? "正在查看原图，返回修复后可继续绘制。"
      : strokes.length === strokeLimit
        ? "已达笔迹上限，可撤销或清空笔迹。"
        : "已绘制 " + strokes.length + " 笔 · 滚轮缩放，按住 Shift 拖动画面。";
    draw();
  }
  function replay() {
    base.clearRect(0, 0, w, h);
    base.drawImage(processed, 0, 0, w, h);
    applyMask(base, original, strokes);
    update();
  }
  function resize(level = zoom, clientX, clientY) {
    const bounds = view.getBoundingClientRect();
    const x =
      clientX === undefined ? view.clientWidth / 2 : clientX - bounds.left;
    const y =
      clientY === undefined ? view.clientHeight / 2 : clientY - bounds.top;
    const rect = sheet.getBoundingClientRect();
    const u = rect.width ? (bounds.left + x - rect.left) / rect.width : 0.5;
    const v = rect.height ? (bounds.top + y - rect.top) / rect.height : 0.5;
    zoom = Math.min(8, Math.max(1, level));
    const scale = zoom * Math.min(view.clientWidth / w, view.clientHeight / h);
    sheet.style.width = w * scale + "px";
    sheet.style.height = h * scale + "px";
    view.scrollLeft = sheet.offsetWidth * u - x;
    view.scrollTop = sheet.offsetHeight * v - y;
    update();
  }
  function remember() {
    undo.push(strokes);
    redo.length = 0;
  }
  for (const key of ["erase", "restore", "pan"])
    pick(key).onclick = () => {
      tool = key;
      compare = false;
      update();
    };
  pick("undo").onclick = () => {
    if (undo.length) {
      redo.push(strokes);
      strokes = undo.pop();
      replay();
    }
  };
  pick("redo").onclick = () => {
    if (redo.length) {
      undo.push(strokes);
      strokes = redo.pop();
      replay();
    }
  };
  pick("reset").onclick = () => {
    remember();
    strokes = [];
    replay();
  };
  pick("compare").onclick = () => {
    compare = !compare;
    update();
  };
  pick("paper").onchange = () => {
    sheet.style.background = pick("paper").value;
  };
  pick("fit").onclick = () => resize(1);
  pick("minus").onclick = () => resize(zoom / 1.5);
  pick("plus").onclick = () => resize(zoom * 1.5);
  size.oninput = soft.oninput = update;
  view.onwheel = (e) => {
    if (active) return;
    e.preventDefault();
    resize(zoom * (e.deltaY < 0 ? 1.25 : 0.8), e.clientX, e.clientY);
  };
  modal.onkeydown = (e) => {
    if (!(e.ctrlKey || e.metaKey) || active) return;
    if (["z", "y"].includes(e.key.toLowerCase())) {
      e.preventDefault();
      pick(e.shiftKey || e.key.toLowerCase() === "y" ? "redo" : "undo").click();
    }
  };
  function position(e) {
    const r = canvas.getBoundingClientRect();
    const x = e.clientX - r.left,
      y = e.clientY - r.top;
    const diameter =
      (Math.max(1, (Math.min(w, h) * size.value) / 1000) * r.width) / w;
    ring.hidden = compare || tool === "pan" || e.shiftKey;
    Object.assign(ring.style, {
      width: diameter + "px",
      height: diameter + "px",
      left: x + "px",
      top: y + "px",
    });
    return [x / r.width, y / r.height].map((n) => Math.min(1, Math.max(0, n)));
  }
  canvas.onpointerdown = (e) => {
    if (e.button || active || !e.isPrimary) return;
    const point = position(e);
    const pan = tool === "pan" || compare || e.shiftKey;
    if (!pan && strokes.length >= strokeLimit) return;
    canvas.setPointerCapture(e.pointerId);
    active = {
      id: e.pointerId,
      x: e.clientX + view.scrollLeft,
      y: e.clientY + view.scrollTop,
    };
    if (!pan)
      active.stroke = {
        tool,
        diameter: size.value / 1000,
        feather: soft.value / 100,
        points: [point],
      };
    draw();
  };
  canvas.onpointermove = (e) => {
    const point = position(e);
    if (e.pointerId !== active?.id) return;
    if (!active.stroke) {
      view.scrollLeft = active.x - e.clientX;
      view.scrollTop = active.y - e.clientY;
      return;
    }
    const points = active.stroke.points;
    if (points.length === pointLimit)
      active.stroke.points = points.filter((_, i) => !(i % 2));
    active.stroke.points.push(point);
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(draw);
  };
  canvas.onpointerleave = () => {
    ring.hidden = true;
  };
  canvas.onpointerup = (e) => {
    if (active?.id !== e.pointerId) return;
    if (active.stroke) {
      remember();
      strokes = [...strokes, active.stroke];
      paintStroke(base, original, active.stroke, scratch);
    }
    active = null;
    update();
  };
  canvas.onpointercancel = canvas.onlostpointercapture = (e) => {
    if (e.pointerId === active?.id) {
      active = null;
      update();
    }
  };
  pick("cancel").onclick = () => modal.close();
  pick("save").onclick = () => {
    result = normalizeMask(strokes);
    modal.close();
  };
  const closed = new Promise(
    (resolve) => (modal.onclose = () => resolve(result)),
  );
  document.body.append(modal);
  const observer = new ResizeObserver(() => resize());
  try {
    modal.showModal();
    replay();
    observer.observe(view);
    return await closed;
  } finally {
    observer.disconnect();
    cancelAnimationFrame(frame);
    modal.remove();
    canvas.width = work.width = scratch.width = 0;
  }
}
