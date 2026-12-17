import { cacheKey, cacheOp } from "./seo.js";
import { Zip, ZipPassThrough } from "fflate";

const DEFAULT_CONCURRENCY = 2;
const MAX_CONCURRENCY = 4;

export function normalizeConcurrency(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_CONCURRENCY;
  return Math.min(MAX_CONCURRENCY, Math.floor(n));
}

export function allocateName(used, base, type) {
  if (!/^image\/(webp|jpeg|png)$/.test(type)) throw Error("无法编码图片");
  const ext = "." + type.split("/")[1];
  let name = base + ext;
  let n = 1;
  while (used.has(name.normalize().toLowerCase()))
    name = base + "_" + ++n + ext;
  used.add(name.normalize().toLowerCase());
  return name;
}

function cell(value) {
  let text = String(value);
  if (/^[\s\u0000-\u001f]*[=+@\-＝＋＠－]/u.test(text)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

export function manifestRows(rows) {
  const list = rows.filter((row) => row.meta);
  if (!list.length) return rows;
  const hasRole = list.some((row) => row.meta.role);
  const lines = [
    hasRole
      ? "SKU,filename,alt,width,height,bytes,role"
      : "SKU,filename,alt,width,height,bytes",
  ];
  for (const { name, blob, meta } of list) {
    const cols = [meta.sku, name, meta.alt, meta.width, meta.height, blob.size];
    if (hasRole) cols.push(meta.role ?? "");
    lines.push(cols.map(cell).join(","));
  }
  return [
    ...rows,
    {
      name: "images.csv",
      blob: new Blob(["\ufeff", lines.join("\r\n")], {
        type: "text/csv;charset=utf-8",
      }),
    },
  ];
}

// fflate's pass-through entries use ZIP32 with UTF-8 names in both headers.
// Reserve extra bytes for descriptors and optional metadata.
export function checkZip(rows) {
  const encoder = new TextEncoder();
  let size = 22;
  if (rows.length >= 65535) throw Error("文件数量超出 ZIP 限制，请分批导出");
  for (const { name, blob } of rows) {
    const bytes = encoder.encode(name).length;
    size += blob.size + 128 + 2 * bytes;
    if (bytes >= 65535 || size >= 0xffffffff)
      throw Error("超出 ZIP 容量限制，请减少尺寸或分批导出");
  }
}

// Store compressed images unchanged. Keep large buffers out of the JS heap between files.
export async function packImages(rows) {
  rows = manifestRows(rows);
  checkZip(rows);
  const parts = [];
  const zip = new Zip((err, chunk) => {
    if (err) throw err;
    parts.push(new Blob([chunk]));
  });
  for (const { name, blob } of rows) {
    const entry = new ZipPassThrough(name);
    zip.add(entry);
    entry.push(new Uint8Array(await blob.arrayBuffer()), true);
  }
  zip.end();
  return new Blob(parts, { type: "application/zip" });
}

function download(blob, name) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = name;
  link.click();
  const timer = setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  timer?.unref?.();
}

export async function runExport(items, process, options = {}) {
  if (!items.length) return { count: 0, cancelled: false };
  const concurrency = normalizeConcurrency(options?.concurrency);
  const modal = document.createElement("dialog");
  modal.className = "pic-tasks";
  modal.setAttribute("aria-label", "批量导出");
  modal.innerHTML = `
    <h2>批量导出</h2>
    <progress aria-label="已处理" style="width:100%;accent-color:var(--blue)"></progress>
    <p role="status"></p>
    <div style="overflow-wrap:anywhere;color:#59657b"></div>
    <pre style="max-height:28vh;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;color:#a44c17;font:inherit"></pre>
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      <button>暂停</button><button>取消</button>
      <button>重试失败项</button><button class="blue">下载成功项</button>
      <button>下载报告</button><button>关闭</button>
    </div>`;
  const [pause, cancel, retry, save, report, close] =
    modal.querySelectorAll("button");
  const title = modal.querySelector("h2"),
    progress = modal.querySelector("progress"),
    stats = modal.querySelector("p"),
    note = modal.querySelector("div"),
    log = modal.querySelector("pre");
  const rows = items.map((item) => ({
    item,
    source:
      item.p.files[item.i].webkitRelativePath || item.p.files[item.i].name,
  }));
  const used = new Set();
  const active = new Set();
  const failed = () => rows.filter((row) => row.failure);
  const successful = () => rows.flatMap((row) => row.outputs ?? []);
  const outputCount = () =>
    rows.reduce(
      (n, row) => n + (row.outputs?.length || row.rawOutputs?.length || 0),
      0,
    );
  let hits = 0,
    cacheIssue = false;
  const messages = () =>
    rows.flatMap((row) =>
      row.failure
        ? [`失败 · ${row.source} · ${row.failure}`]
        : (row.warnings || []).map(
            (msg) =>
              `提醒 · ${row.source} → ${row.name || row.rawOutputs?.[0]?.base || row.source} · ${msg}`,
          ),
    );
  let paused = false,
    cancelled = false,
    waiters = [],
    running = false,
    packing = false;
  const closed = new Promise((resolve) => (modal.onclose = resolve));
  let averageMs = 0;

  function wakeAll() {
    const list = waiters;
    waiters = [];
    for (const resolve of list) resolve();
  }

  async function waitIfPaused() {
    while (paused && !cancelled) {
      await new Promise((resolve) => waiters.push(resolve));
    }
  }

  function commitRow(row) {
    if (!row.rawOutputs || row.outputs) return;
    row.outputs = row.rawOutputs.map(({ base, blob, meta }) => ({
      name: allocateName(used, base, blob.type),
      blob,
      meta,
    }));
    row.name = row.outputs[0].name;
    delete row.rawOutputs;
  }

  function update() {
    progress.max = rows.length;
    const finished = rows.filter((r) => r.outputs || r.rawOutputs).length;
    progress.value = finished + failed().length;
    const notices = messages();
    stats.textContent = `${progress.value} / ${rows.length} 张 · 成功 ${finished} · 成图 ${outputCount()} · 失败 ${failed().length} · 提醒 ${notices.length - failed().length}`;
    if (
      running &&
      !paused &&
      !cancelled &&
      averageMs > 0 &&
      progress.value < rows.length
    ) {
      const remaining = rows.length - progress.value;
      const lanes = Math.min(concurrency, remaining);
      stats.textContent +=
        " · 约余 " +
        Math.ceil((averageMs * remaining) / (lanes * 1000)) +
        " 秒";
    }
    if (hits) stats.textContent += " · 复用 " + hits;
    if (cacheIssue) stats.textContent += " · 缓存不可用，已正常处理";
    log.textContent = notices.join("\n");
    log.hidden = !notices.length;
    pause.hidden = cancel.hidden = !running || cancelled;
    pause.textContent = paused ? "继续" : "暂停";
    retry.hidden = running || packing || !failed().length || cancelled;
    save.hidden = running || packing || !used.size;
    report.hidden = running || packing || !notices.length;
    close.hidden = running || packing;
    title.textContent = packing
      ? "正在打包…"
      : cancelled
        ? running
          ? "正在取消…"
          : "已取消"
        : paused
          ? "已暂停"
          : running
            ? "正在导出"
            : failed().length
              ? "部分图片失败"
              : "处理完成";
  }

  async function pack(auto = false) {
    if (packing || running) return;
    packing = true;
    update();
    try {
      download(await packImages(successful()), "Pic-Studio.zip");
      note.textContent = "已请求下载 ZIP，若下载未启动可再次点击下载。";
      if (auto && !messages().length && !cacheIssue) modal.close();
    } catch (e) {
      note.textContent = "打包失败，请重试。" + e.message;
    } finally {
      packing = false;
      update();
    }
  }

  async function run(batch) {
    if (!batch.length || packing) return;
    running = true;
    for (const row of batch) {
      delete row.failure;
      delete row.rawOutputs;
    }
    active.clear();
    update();

    let nextIndex = 0;
    let commitCursor = 0;

    // Assign deduplicated filenames strictly in original batch order as soon as
    // preceding items finish or fail, keeping ZIP order and naming deterministic.
    function commitReady() {
      while (commitCursor < batch.length) {
        const current = batch[commitCursor];
        if (current.outputs || current.failure) {
          commitCursor++;
          continue;
        }
        if (current.rawOutputs) {
          commitRow(current);
          commitCursor++;
          continue;
        }
        break;
      }
    }

    async function processRow(row) {
      const start = performance.now();
      active.add(row.source);
      if (!paused && !cancelled) note.textContent = [...active].join(" · ");
      try {
        let result, key;
        if (row.item.d?.seo?.resume) {
          try {
            key = await cacheKey(row.item);
            result = await cacheOp("get", key);
            if (result) hits++;
          } catch {
            cacheIssue = true;
          }
        }
        if (!result) {
          result = await process(row.item);
          if (key) {
            try {
              await cacheOp("put", key, result);
            } catch {
              cacheIssue = true;
            }
          }
        }
        const outputs = [result, ...(result.variants ?? [])];
        if (
          outputs.some(
            (o) =>
              !o.blob?.size || !/^image\/(webp|jpeg|png)$/.test(o.blob.type),
          )
        )
          throw Error("无法编码图片");
        row.rawOutputs = outputs;
        row.warnings = result.warnings ?? [];
      } catch (e) {
        delete row.rawOutputs;
        row.failure = e?.message || "无法处理图片";
      } finally {
        active.delete(row.source);
      }
      commitReady();
      const elapsed = performance.now() - start;
      averageMs = averageMs ? 0.85 * averageMs + 0.15 * elapsed : elapsed;
      if (paused && !cancelled) note.textContent = "点击继续即可处理下一张。";
      else if (!cancelled && active.size)
        note.textContent = [...active].join(" · ");
      update();
    }

    async function workerLoop() {
      while (true) {
        await waitIfPaused();
        if (cancelled) break;
        if (nextIndex >= batch.length) break;
        const row = batch[nextIndex++];
        if (row.outputs || row.rawOutputs) continue;
        await processRow(row);
      }
    }

    const workerCount = Math.min(concurrency, batch.length);
    await Promise.all(Array.from({ length: workerCount }, () => workerLoop()));

    // Flush any completed out-of-order rows (e.g. after cancellation) in original order.
    for (const row of batch) {
      if (row.rawOutputs) commitRow(row);
    }

    paused = running = false;
    active.clear();
    const done = rows.filter((r) => r.outputs || r.failure).length;
    note.textContent = cancelled
      ? `剩余 ${rows.length - done} 张未处理。`
      : "";
    update();
    if (!cancelled && !failed().length) await pack(true);
  }

  pause.onclick = () => {
    if (!running || cancelled) return;
    paused = !paused;
    if (paused) note.textContent = "当前图片处理完后暂停。";
    else {
      if (active.size) note.textContent = [...active].join(" · ");
      wakeAll();
    }
    update();
  };
  cancel.onclick = () => {
    if (!running || cancelled) return;
    cancelled = true;
    paused = false;
    note.textContent = "正在等待当前图片处理结束。";
    wakeAll();
    update();
  };
  modal.oncancel = (e) => {
    e.preventDefault();
    if (!packing) running ? cancel.click() : modal.close();
  };
  close.onclick = () => modal.close();
  save.onclick = () => pack();
  report.onclick = () =>
    download(
      new Blob(["\ufeff", stats.textContent, "\n", log.textContent], {
        type: "text/plain;charset=utf-8",
      }),
      "Pic-Studio-report.txt",
    );
  retry.onclick = () => {
    if (running || packing || cancelled) return;
    run(failed());
  };
  document.body.append(modal);
  try {
    running = true;
    update();
    modal.showModal();
    await run(rows);
    await closed;
    return { count: used.size, cancelled };
  } finally {
    modal.remove();
  }
}
