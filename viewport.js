const $ = (id) => document.getElementById(id);
export function setupViewport(stage) {
  let zoom = 1,
    x = 0,
    y = 0,
    pan,
    canvas;
  function draw() {
    if (!canvas) return;
    const limitX = Math.max(
      0,
      (canvas.clientWidth * zoom - stage.clientWidth) / 2,
    );
    const limitY = Math.max(
      0,
      (canvas.clientHeight * zoom - stage.clientHeight) / 2,
    );
    x = Math.min(limitX, Math.max(-limitX, x));
    y = Math.min(limitY, Math.max(-limitY, y));
    canvas.style.transform =
      "translate(" + x + "px," + y + "px) scale(" + zoom + ")";
    $("fit").textContent = Math.round(100 * zoom) + "%";
  }
  function resize(k) {
    zoom = Math.max(0.5, Math.min(6, k));
    draw();
  }
  $("fit").onclick = () => resize(1);
  $("minus").onclick = () => resize(zoom - 0.25);
  $("plus").onclick = () => resize(zoom + 0.25);
  stage.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      resize(zoom - Math.sign(e.deltaY) * 0.25);
    },
    { passive: false },
  );
  stage.addEventListener(
    "pointerdown",
    (e) => {
      if (!((e.altKey && e.shiftKey) || e.button === 1)) return;
      e.preventDefault();
      e.stopPropagation();
      stage.setPointerCapture(e.pointerId);
      pan = { x: x - e.clientX, y: y - e.clientY };
    },
    true,
  );
  stage.addEventListener("pointermove", (e) => {
    if (!pan) return;
    x = pan.x + e.clientX;
    y = pan.y + e.clientY;
    draw();
  });
  stage.addEventListener("lostpointercapture", () => (pan = null));
  new ResizeObserver(draw).observe(stage);
  return {
    bind(c) {
      canvas = c;
      draw();
    },
  };
}
export function setupHistory(capture, apply, refresh) {
  let list = [],
    index = -1,
    lastInput = null,
    lastTime = 0;
  function update() {
    $("undo").disabled = index <= 0;
    $("redo").disabled = index >= list.length - 1;
  }
  function reset() {
    list = [];
    index = -1;
    lastInput = null;
    update();
  }
  function record() {
    const value = capture();
    const json = JSON.stringify(value);
    if (json === list[index]?.json) return false;
    const target = document.activeElement;
    const now = performance.now();
    const merge =
      target === lastInput &&
      target.matches("textarea,input:not([type=checkbox])") &&
      now - lastTime < 550 &&
      index > 0;
    lastTime = now;
    lastInput = target;
    list.splice(merge ? index : index + 1);
    list.push({ json });
    let total = 0;
    for (let i = list.length - 1; i > 0; i--) {
      total += list[i].json.length;
      if (total > 12000000 || list.length - i >= 50) {
        list.splice(0, i);
        break;
      }
    }
    index = list.length - 1;
    update();
    return index > 0;
  }
  function move(n) {
    if (!list[index + n]) return;
    lastInput = null;
    index += n;
    apply(JSON.parse(list[index].json));
    update();
    refresh();
  }
  $("undo").onclick = () => move(-1);
  $("redo").onclick = () => move(1);
  document.addEventListener("keydown", (e) => {
    if (
      $("welcome")?.hidden === false ||
      document.body.classList.contains("is-processing") ||
      document.querySelector("dialog[open]") ||
      e.target.matches("input,textarea,select,[contenteditable]")
    )
      return;
    if (e.ctrlKey || e.metaKey) {
      const key = e.key.toLowerCase();
      if (key === "z" || key === "y") {
        e.preventDefault();
        move(key === "y" || e.shiftKey ? 1 : -1);
      }
    } else if (!$("singleBar").hidden) return;
    else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      $(e.key === "ArrowLeft" ? "prev" : "next").click();
    }
  });
  return { record, reset };
}
