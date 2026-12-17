import { Zip, ZipPassThrough } from "fflate";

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

// Store compressed images unchanged. Keep large buffers out of the JS heap between files.
export async function packImages(rows) {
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
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

export async function runExport(items, process) {
  if (!items.length) return { count: 0, cancelled: false };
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
  const failed = () => rows.filter((row) => row.failure);
  const successful = () => rows.filter((row) => row.blob);
  const messages = () =>
    rows.flatMap((row) =>
      row.failure
        ? [`失败 · ${row.source} · ${row.failure}`]
        : (row.warnings || []).map(
            (msg) => `提醒 · ${row.source} → ${row.name} · ${msg}`,
          ),
    );
  let paused = false,
    cancelled = false,
    wake,
    running = false,
    packing = false;
  const closed = new Promise((resolve) => (modal.onclose = resolve));
  function update() {
    progress.max = rows.length;
    progress.value = used.size + failed().length;
    const notices = messages();
    stats.textContent = `${progress.value} / ${rows.length} 张 · 成功 ${used.size} · 失败 ${failed().length} · 提醒 ${notices.length - failed().length}`;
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
    packing = true;
    update();
    try {
      download(await packImages(successful()), "Pic-Studio.zip");
      note.textContent = "已请求下载 ZIP，若下载未启动可再次点击下载。";
      if (auto && !messages().length) modal.close();
    } catch (e) {
      note.textContent = "打包失败，请重试。" + e.message;
    } finally {
      packing = false;
      update();
    }
  }

  async function run(batch) {
    running = true;
    for (const row of batch) delete row.failure;
    update();
    for (const row of batch) {
      if (paused && !cancelled)
        await new Promise((resolve) => (wake = resolve));
      if (cancelled) break;
      note.textContent = row.source;
      try {
        const { blob, base, warnings = [] } = await process(row.item);
        if (!blob?.size) throw Error("图片内容为空");
        row.name = allocateName(used, base, blob.type);
        row.blob = blob;
        row.warnings = warnings;
      } catch (e) {
        row.failure = e?.message || "无法处理图片";
      }
      if (paused) note.textContent = "点击继续即可处理下一张。";
      update();
    }
    paused = running = false;
    note.textContent = cancelled
      ? `剩余 ${rows.length - progress.value} 张未处理。`
      : "";
    update();
    if (!cancelled && !failed().length) await pack(true);
  }

  pause.onclick = () => {
    paused = !paused;
    if (paused) note.textContent = "当前图片处理完后暂停。";
    else wake?.();
    update();
  };
  cancel.onclick = () => {
    cancelled = true;
    paused = false;
    note.textContent = "正在等待当前图片处理结束。";
    wake?.();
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
  retry.onclick = () => run(failed());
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
