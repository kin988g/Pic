import { repairTexture } from "./texture.js";
import { repairGradient } from "./repair.js";
import { recognizeOriented } from "./orientation.js";
import { mergeTextDetections } from "./dbnet-codec.js";
import { isValidOnnxHeader } from "./model-spec.js";
import { modelManager } from "./onnx-pool.js";
const DEFAULT_IDLE_MS = 45_000;

const TEXT_DET_CACHE = "pic-text-det-models-v1";
const TEXT_DET_BLOB_URL = "https://pic.local/text-det-model.onnx";
const TEXT_DET_META_URL = "https://pic.local/text-det-model.json";

let textDetWorker = null;
let textDetPending = new Map();
let textDetJobId = 0;
let textDetWeights = null; // { blob, name, bytes, key }
let textDetCacheChecked = false;
let textDetDevice = null;

async function openTextDetCache() {
  if (typeof caches === "undefined") return null;
  try {
    return await caches.open(TEXT_DET_CACHE);
  } catch {
    return null;
  }
}

async function releaseTextDetWorker() {
  if (!textDetWorker) return;
  const worker = textDetWorker;
  const pending = textDetPending;
  textDetWorker = null;
  textDetPending = new Map();
  for (const job of pending.values()) {
    job.reject(new Error("文字检测引擎已释放"));
  }
  try {
    worker.terminate();
  } catch {
    // Best-effort worker cleanup.
  }
}

modelManager.register("text-det", {
  release: releaseTextDetWorker,
});

function ensureTextDetWorker() {
  if (textDetWorker) return textDetWorker;
  const worker = new Worker(new URL("./dbnet.worker.js", import.meta.url), {
    type: "module",
  });
  const pending = new Map();
  textDetWorker = worker;
  textDetPending = pending;
  worker.onmessage = ({ data }) => {
    const job = pending.get(data.id);
    if (!job) return;
    pending.delete(data.id);
    if (data.error) job.reject(new Error(data.error));
    else job.resolve(data);
  };
  worker.onerror = () => {
    worker.terminate();
    if (textDetWorker === worker) {
      textDetWorker = null;
      textDetPending = new Map();
    }
    for (const job of pending.values()) {
      job.reject(new Error("无法加载 DBNet 文字检测引擎"));
    }
    pending.clear();
  };
  return worker;
}

function submitTextDet(payload, transfers = []) {
  const worker = ensureTextDetWorker();
  const pending = textDetPending;
  return new Promise((resolve, reject) => {
    const id = ++textDetJobId;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, ...payload }, transfers);
  });
}

export async function getTextDetModelInfo() {
  if (!textDetWeights && !textDetCacheChecked) {
    textDetCacheChecked = true;
    const cache = await openTextDetCache();
    if (cache) {
      try {
        const [blobRes, metaRes] = await Promise.all([
          cache.match(TEXT_DET_BLOB_URL),
          cache.match(TEXT_DET_META_URL),
        ]);
        if (blobRes && metaRes) {
          const blob = await blobRes.blob();
          const meta = await metaRes.json();
          if (blob.size > 0 && meta?.name) {
            textDetWeights = {
              blob,
              name: String(meta.name),
              bytes: blob.size,
              key: `${meta.name}:${blob.size}`,
            };
          }
        }
      } catch {
        // Ignore broken cache entries.
      }
    }
  }
  if (!textDetWeights) {
    return { ready: false, name: "", bytes: 0, device: textDetDevice };
  }
  return {
    ready: true,
    name: textDetWeights.name,
    bytes: textDetWeights.bytes,
    device: textDetDevice,
  };
}

export async function loadTextDetModel(file) {
  if (!file || typeof file.arrayBuffer !== "function") {
    throw new Error("请选择有效的本地 DBNet .onnx 模型文件");
  }
  const name = String(file.name || "dbnet.onnx").trim() || "dbnet.onnx";
  if (!/\.onnx$/i.test(name)) {
    throw new Error(
      "仅支持 .onnx 格式（推荐 PaddleOCR ch_PP-OCRv4_det_infer.onnx / PP-OCRv5_mobile_det.onnx）",
    );
  }
  if (!Number.isFinite(file.size) || file.size < 1024) {
    throw new Error("模型文件过小或已损坏");
  }
  const buffer = await file.arrayBuffer();
  const header = new Uint8Array(buffer, 0, Math.min(64, buffer.byteLength));
  if (!isValidOnnxHeader(header)) {
    throw new Error("模型文件已损坏或不是有效的 ONNX 格式");
  }
  const blob = new Blob([buffer], { type: "application/octet-stream" });
  const key = `${name}:${blob.size}:${Date.now()}`;

  if (typeof Worker !== "undefined") {
    await modelManager.acquire("text-det");
    try {
      const res = await submitTextDet({ type: "init", modelKey: key, weights: blob });
      if (res.device) textDetDevice = res.device;
    } catch (err) {
      await modelManager.release("text-det");
      throw new Error("DBNet 文字检测模型加载失败：" + (err?.message || err));
    }
  }

  textDetWeights = { blob, name, bytes: blob.size, key };
  textDetCacheChecked = true;

  let warning = "";
  try {
    const cache = await openTextDetCache();
    if (cache) {
      await Promise.all([
        cache.put(TEXT_DET_BLOB_URL, new Response(blob)),
        cache.put(
          TEXT_DET_META_URL,
          new Response(
            JSON.stringify({ name, bytes: blob.size, savedAt: Date.now() }),
            { headers: { "content-type": "application/json" } },
          ),
        ),
      ]);
    } else {
      warning = "模型已载入（当前环境不支持持久化缓存，刷新后需重新选择）";
    }
  } catch {
    warning = "模型可用，但浏览器未能保存缓存（刷新后需重新载入）";
  }

  return { name, bytes: blob.size, device: textDetDevice, warning };
}

export async function removeTextDetModel() {
  textDetWeights = null;
  textDetDevice = null;
  textDetCacheChecked = true;
  await modelManager.release("text-det");
  const cache = await openTextDetCache();
  if (cache) {
    try {
      await Promise.all([
        cache.delete(TEXT_DET_BLOB_URL),
        cache.delete(TEXT_DET_META_URL),
      ]);
    } catch {
      // Ignore cleanup failures.
    }
  }
}

export async function detectTextWithDbNet(canvas) {
  if (!canvas || typeof Worker === "undefined") return [];
  const info = await getTextDetModelInfo();
  if (!info.ready || !textDetWeights?.blob) return [];
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const { width, height } = canvas;
  if (!ctx || !width || !height) return [];
  const rgba = new Uint8ClampedArray(ctx.getImageData(0, 0, width, height).data);
  await modelManager.acquire("text-det");
  const reply = await submitTextDet(
    {
      type: "detect",
      rgba,
      width,
      height,
      modelKey: textDetWeights.key,
      weights: textDetWeights.blob,
    },
    [rgba.buffer],
  );
  if (reply.device) textDetDevice = reply.device;
  return Array.isArray(reply.boxes) ? reply.boxes : [];
}

export function createOcrPool(factory, idleMs = DEFAULT_IDLE_MS) {
  const timeout =
    Number.isFinite(idleMs) && idleMs >= 0 ? idleMs : DEFAULT_IDLE_MS;
  let worker = null;
  let queue = Promise.resolve();
  let pending = 0;
  let idleTimer = null;

  function clearIdleTimer() {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  async function destroyWorker() {
    clearIdleTimer();
    const current = worker;
    worker = null;
    if (current) {
      try {
        await current.terminate?.();
      } catch {
        // Ignore terminate errors on an already broken worker.
      }
    }
  }

  function scheduleIdle() {
    clearIdleTimer();
    if (pending > 0 || !worker) return;
    if (timeout === 0) {
      void destroyWorker();
      return;
    }
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (pending === 0) void destroyWorker();
    }, timeout);
    idleTimer?.unref?.();
  }

  function run(task) {
    pending++;
    clearIdleTimer();
    const exec = async () => {
      try {
        if (!worker) worker = await factory();
        return await task(worker);
      } catch (err) {
        await destroyWorker();
        throw err;
      } finally {
        pending--;
        if (pending === 0 && worker) scheduleIdle();
      }
    };
    const result = queue.then(exec, exec);
    queue = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  function release() {
    clearIdleTimer();
    const done = queue.then(destroyWorker, destroyWorker);
    queue = done.then(
      () => {},
      () => {},
    );
    return done;
  }

  return { run, release };
}

async function engine() {
  const { createWorker, PSM } = await import("tesseract.js");
  const path = import.meta.env.BASE_URL + "pic-ocr-assets";
  const worker = await createWorker("eng+chi_sim", 1, {
    workerPath: path + "/worker.min.js",
    workerBlobURL: false,
    corePath: path + "/tesseract-core-lstm.wasm.js",
    langPath: path,
    cacheMethod: "none",
  });
  await worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT });
  return worker;
}

const defaultPool = createOcrPool(engine, DEFAULT_IDLE_MS);

export function releaseOcrWorker() {
  return defaultPool.release();
}

async function runRecognize(worker, canvas, oriented) {
  const data = oriented
    ? await recognizeOriented(worker, canvas)
    : (await worker.recognize(canvas, {}, { blocks: true })).data;
  const rows = [];
  for (const block of data.blocks || [])
    for (const para of block.paragraphs)
      for (const line of para.lines) {
        const { x0, x1, y0, y1 } = line.bbox;
        if (!line.text.trim() || x1 <= x0 || y1 <= y0) continue;
        rows.push({
          label: line.text.trim(),
          rotation: line.rotation,
          x: x0 / canvas.width,
          y: y0 / canvas.height,
          w: (x1 - x0) / canvas.width,
          h: (y1 - y0) / canvas.height,
          enabled: false,
          text: "",
          ink: "#20283a",
          paper: "#ffffff",
          auto: true,
        });
      }
  return rows;
}

export async function recognize(canvas, shared, oriented = false) {
  const rows = shared
    ? await runRecognize(shared, canvas, oriented)
    : await defaultPool.run((worker) => runRecognize(worker, canvas, oriented));
  if (typeof Worker !== "undefined") {
    try {
      const dbBoxes = await detectTextWithDbNet(canvas);
      if (dbBoxes.length) return mergeTextDetections(rows, dbBoxes);
    } catch (err) {
      console.warn("DBNet 文字检测失败，已回退纯 Tesseract 结果：", err);
    }
  }
  return rows;
}

// Sample the top and bottom margins independently for each product image.
// A median reduces the influence of isolated stray marks on solid backgrounds.
function sample(ctx, x, y, w, h, s) {
  let channels = [[], [], []];
  for (const edge of [y, y + h]) {
    const line = ctx.getImageData(x, Math.min(s - 1, edge), w, 1).data;
    for (let i = 0; i < line.length; i += 4)
      channels.forEach((c, j) => c.push(line[i + j]));
  }
  return (
    "rgb(" + channels.map((c) => c.sort((a, b) => a - b)[w]).join(",") + ")"
  );
}
export function drawOCR(ctx, s, settings, expand) {
  if (!Array.isArray(settings)) return false;
  let fallback = false;
  for (const row of settings) {
    if (!row.enabled) continue;
    const sideways = row.rotation === 90 || row.rotation === 270;
    const pad = Math.max(2, Math.round(s * (sideways ? row.w : row.h) * 0.1));
    const x = Math.max(0, Math.floor(row.x * s) - pad),
      y = Math.max(0, Math.floor(row.y * s) - pad);
    const w = Math.min(s, Math.round((row.x + row.w) * s) + pad) - x,
      h = Math.min(s, Math.round((row.y + row.h) * s) + pad) - y;
    if (!(w > 0 && h > 0)) continue;
    ctx.save();
    const repaired =
      (row.texture && repairTexture(ctx, x, y, w, h, s, settings)) ||
      (row.repair && repairGradient(ctx, x, y, w, h, s));
    if (!repaired) {
      if (row.repair || row.texture) fallback = true;
      ctx.fillStyle = row.auto ? sample(ctx, x, y, w, h, s) : row.paper;
      ctx.fillRect(x, y, w, h);
    }
    if (row.text) {
      ctx.fillStyle = row.ink;
      ctx.textBaseline = "middle";
      ctx.textAlign = "center";
      ctx.font =
        "600 " + Math.max(1, (sideways ? w : h) * 0.88) + "px sans-serif";
      if (row.rotation) {
        ctx.translate(x + w / 2, y + h / 2);
        ctx.rotate((-row.rotation * Math.PI) / 180);
        ctx.fillText(expand(row.text), 0, 0, sideways ? h : w);
      } else ctx.fillText(expand(row.text), x + w / 2, y + h / 2, w);
    }
    ctx.restore();
  }
  return fallback;
}
export function setupOCR(container, getCanvas, refresh) {
  container.innerHTML = `<strong>原图文字替换</strong>
  <button type="button">识别当前图片的中英文</button>
  <small>勾选要覆盖的文字行。批量时按相同位置覆盖，适用于版式一致的图片。纹理修复取自邻近区域，适合重复纹理，可能复制周边细节。两项都选时先尝试纹理，再尝试渐变，失败则退回底色覆盖。请先预览。</small>
  <div aria-live="polite" hidden></div><div hidden></div>`;
  container.insertAdjacentHTML(
    "beforeend",
    '<label><input type="checkbox" data-key="orientation">尝试四个方向（较慢）</label>',
  );
  const [, scan, , status, list] = container.children;
  let rows = [],
    generation = 0;
  function show() {
    list.replaceChildren();
    list.hidden = !rows.length;
    rows.forEach((row) => {
      const panel = document.createElement("div");
      panel.style.cssText =
        "display:grid;gap:8px;margin-bottom:10px;min-width:0";
      panel.innerHTML = `<label style="white-space:normal;overflow-wrap:anywhere"><input type="checkbox" data-key="enabled"><span></span></label>
      <input data-key="text" placeholder="留空擦除，或输入 {SKU} 等">
      <label><input type="checkbox" data-key="texture">尝试邻近纹理修复</label>
      <label><input type="checkbox" data-key="repair">尝试渐变背景修复</label>
      <label><input type="checkbox" data-key="auto">自动取色
      <input type="color" data-key="paper" aria-label="覆盖底色">字色<input type="color" data-key="ink" aria-label="替换字色"></label>`;
      panel.querySelector("span").textContent = row.label;
      const paper = panel.querySelector("[data-key=paper]");
      paper.disabled = row.auto;
      for (const input of panel.querySelectorAll("input")) {
        const key = input.dataset.key,
          attr = input.type === "checkbox" ? "checked" : "value";
        input[attr] = row[key];
        input.oninput = (e) => {
          e.stopPropagation();
          row[key] = input[attr];
          paper.disabled = row.auto;
          refresh();
        };
      }
      list.append(panel);
    });
  }
  scan.onclick = async () => {
    if (
      rows.some((r) => r.enabled) &&
      !confirm("重新识别将替换已选文字区域，继续吗？")
    )
      return;
    const run = ++generation;
    scan.disabled = true;
    status.hidden = false;
    status.textContent = "正在本地识别…";
    try {
      const found = await recognize(
        await getCanvas(),
        null,
        container.querySelector("[data-key=orientation]").checked,
      );
      if (run !== generation) return;
      if (!found.length) {
        status.textContent = "未识别到文字，已保留原设置。";
        return;
      }
      rows = normalizeOCR(found);
      status.textContent = "识别到 " + rows.length + " 行";
      show();
      refresh();
    } catch (err) {
      if (run === generation)
        status.textContent = "识别失败，请检查图片和本地语言包。";
      console.error(err);
    } finally {
      scan.disabled = false;
    }
  };
  return {
    get: () => structuredClone(rows),
    set(value) {
      generation++;
      status.hidden = true;
      rows = normalizeOCR(value);
      show();
    },
  };
}
export function normalizeOCR(value) {
  const validColor = (v, fallback) =>
    typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v) ? v : fallback;
  const text = (v) => (typeof v === "string" ? v.slice(0, 1000) : "");
  return Array.isArray(value)
    ? value
        .filter(
          (row) =>
            row &&
            [row.x, row.y, row.w, row.h].every(
              (a) => Number.isFinite(a) && a >= 0 && a <= 1,
            ) &&
            row.w > 0 &&
            row.h > 0 &&
            row.x + row.w <= 1.000001 &&
            row.y + row.h <= 1.000001,
        )
        .slice(0, 200)
        .map(
          ({
            x,
            y,
            w,
            h,
            enabled,
            label,
            rotation,
            text: replacement,
            ink,
            paper,
            auto,
            texture,
            repair,
          }) => ({
            x,
            y,
            w,
            h,
            enabled: enabled === true,
            label: text(label),
            rotation: [90, 180, 270].includes(rotation) ? rotation : 0,
            text: text(replacement),
            ink: validColor(ink, "#20283a"),
            paper: validColor(paper, "#ffffff"),
            auto: auto !== false,
            repair: repair === true,
            texture: texture === true,
          }),
        )
    : [];
}

// Exact lines only: a substring such as "18" must never erase "1/18".
export function dictionaryRows(rows, lines) {
  const substitutions = new Map(
    lines.map(([key, value]) => [key.trim().toLowerCase(), value]),
  );
  return normalizeOCR(rows)
    .filter((row) => substitutions.has(row.label.trim().toLowerCase()))
    .map((row) => ({
      ...row,
      enabled: true,
      text: substitutions.get(row.label.trim().toLowerCase()),
    }));
}

export function scanBatch(items, base, commit) {
  const dialog = document.createElement("dialog");
  dialog.innerHTML = `<h2>逐图识别与替换</h2><p>处理启用原图文字替换的图片，按整行匹配，忽略大小写。每行用 = 分隔，右边留空表示擦除。建议先在同版式图片上试用。</p>
<textarea rows="5" aria-label="文字词典" placeholder="高品质橡胶=Premium Rubber&#10;MODEL={SKU}"></textarea>
<label><input type="checkbox" checked>先试当前图片</label><label><input type="checkbox" data-direction>尝试四个方向（较慢）</label>
<label><input type="checkbox" data-texture>优先尝试邻近纹理修复，适合重复纹理，请核对周边细节</label>
<label><input type="checkbox" data-repair>尝试渐变背景修复，取样不可靠时退回自动取色</label>
<p role="status"></p><div style="max-height:32vh;overflow:auto"></div>
<footer><button>关闭</button><button>开始识别</button><button class="blue" disabled>应用勾选项</button></footer>`;
  const [close, run, apply] = dialog.querySelectorAll("button"),
    list = dialog.querySelector("div"),
    status = dialog.querySelector("[role=status]"),
    input = dialog.querySelector("textarea"),
    single = dialog.querySelector("input"),
    texture = dialog.querySelector("[data-texture]"),
    repair = dialog.querySelector("[data-repair]"),
    direction = dialog.querySelector("[data-direction]");
  let active = false,
    stop = false,
    results = [];
  function exit() {
    if (active) {
      stop = true;
      close.disabled = true;
      status.textContent = "当前图片完成后停止…";
    } else dialog.close();
  }
  close.onclick = exit;
  dialog.oncancel = (e) => {
    e.preventDefault();
    exit();
  };
  dialog.onclose = () => dialog.remove();
  run.onclick = async () => {
    const dict = input.value
      .split("\n")
      .filter((x) => x.trim())
      .map((x) => [
        x.slice(0, x.indexOf("=")).trim(),
        x.slice(x.indexOf("=") + 1).trim(),
      ]);
    if (
      !dict.length ||
      dict.some(
        ([key, value], i) =>
          !key ||
          !input.value
            .split("\n")
            .filter((x) => x.trim())
            [i].includes("=") ||
          value.length > 1000,
      )
    ) {
      status.textContent = "请按 原文=新文字 填写词典";
      return;
    }
    active = true;
    stop = false;
    run.disabled =
      apply.disabled =
      input.disabled =
      single.disabled =
      texture.disabled =
      repair.disabled =
      direction.disabled =
        true;
    close.textContent = "停止";
    results = [];
    list.replaceChildren();
    let worker,
      done = 0,
      bad = 0;
    const todo = (single.checked ? items.slice(0, 1) : items).filter(
      (x) => x.d.workflow.includes("ocr") && x.d.workflow.includes("subject"),
    );
    try {
      status.textContent = "正在加载本地字库…";
      worker = await engine();
      for (const item of todo) {
        if (stop) break;
        let canvas;
        try {
          canvas = await base(item);
          const rows = dictionaryRows(
            await recognize(canvas, worker, direction.checked),
            dict,
          );
          for (const row of rows) {
            const check = document.createElement("input"),
              label = document.createElement("label");
            check.type = "checkbox";
            label.style =
              "white-space:normal;overflow-wrap:anywhere;margin:8px 0";
            label.append(
              check,
              document.createTextNode(
                item.p.data.SKU +
                  " / " +
                  item.p.files[item.i].name +
                  " · " +
                  row.label +
                  " → " +
                  (row.text || "擦除"),
              ),
            );
            list.append(label);
            results.push({ item, row, check });
          }
        } catch {
          bad++;
        } finally {
          if (canvas) canvas.width = 0;
        }
        status.textContent =
          "已识别 " +
          ++done +
          " / " +
          todo.length +
          " 张 · 命中 " +
          results.length +
          " 行 · 失败 " +
          bad +
          " 张";
      }
      if (!todo.length) status.textContent = "请在流程中启用主体和原图文字替换";
    } catch {
      status.textContent = "无法加载本地识别引擎";
    } finally {
      active = false;
      run.disabled =
        close.disabled =
        input.disabled =
        single.disabled =
        texture.disabled =
        repair.disabled =
        direction.disabled =
          false;
      close.textContent = "关闭";
      apply.disabled = !results.length;
      if (worker) await worker.terminate();
    }
  };
  apply.onclick = () => {
    const selected = new Map();
    for (const { check, item, row } of results)
      if (check.checked) {
        if (!selected.has(item)) selected.set(item, []);
        selected
          .get(item)
          .push({ ...row, texture: texture.checked, repair: repair.checked });
      }
    if (!selected.size) {
      status.textContent = "请先勾选需要替换的行";
      return;
    }
    for (const [item, rows] of selected) commit(item, rows);
    dialog.close();
  };
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}
