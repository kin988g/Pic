import "./projects.css";
import {
  detachFiles,
  projectBackup,
  readBackup,
  withPath,
} from "./project-file.js";

function openDatabase() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("pic-studio-projects", 1);
    req.onupgradeneeded = () => {
      for (const store of ["recent", "settings", "images"])
        req.result.createObjectStore(store);
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => resolve(req.result);
  });
}

async function transaction(stores, write, work) {
  const db = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(stores, write ? "readwrite" : "readonly");
      tx.onabort = () => reject(tx.error || Error("浏览器未完成存储操作。"));
      const results = work(...stores.map((name) => tx.objectStore(name)));
      tx.oncomplete = () => resolve(results?.map((r) => r.result));
    });
  } finally {
    db.close();
  }
}
const all = ["recent", "settings", "images"];
async function store({ id, name }, { products, state }, writePhotos) {
  const meta = {
    id,
    name,
    updated: Date.now(),
    count: products.length,
    images: products.reduce((n, p) => n + p.files.length, 0),
  };
  await transaction(
    writePhotos ? all : all.slice(0, 2),
    true,
    (recent, settings, images) => {
      recent.put(meta, id);
      settings.put(state, id);
      if (images)
        images.put(
          products.map(({ data, files }) => ({
            data,
            files,
            paths: files.map((f) => f.webkitRelativePath),
          })),
          id,
        );
    },
  );
}
async function load(id) {
  const [state, rows] = await transaction(
    ["settings", "images"],
    false,
    (s, i) => [s.get(id), i.get(id)],
  );
  if (!rows || !state) throw Error("项目已被删除。");
  const products = rows.map(({ data, files, paths }) => ({
    data,
    files: files.map((f, i) => withPath(f, paths[i])),
  }));
  return { state, products };
}
const makeProject = (name) => ({
  id: Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-"),
  name: name.trim().slice(0, 60) || "未命名项目",
});
const message = (e) =>
  e?.name === "QuotaExceededError"
    ? "浏览器空间不足，请备份当前项目并清理旧项目。"
    : e.message || "保存失败，请检查浏览器的存储权限。";

export function setupProjects(
  container,
  capture,
  restore,
  hasProject = () => true,
) {
  const button = document.createElement("button");
  button.className = "pic-project-open";
  button.innerHTML = "项目 <span></span>";
  container.append(button);
  const badge = button.querySelector("span");
  const modal = document.createElement("dialog");
  modal.className = "pic-projects";
  modal.setAttribute("aria-label", "项目管理");
  modal.innerHTML = `
 <button style="float:right">关闭</button><h2>项目管理</h2>
 <p>修改后自动保存在当前浏览器，包含原图和商品信息。清除网站数据会移除项目，请另存备份。</p>
 <div class="commands">
 <input aria-label="项目名称" maxlength="60" placeholder="项目名称">
 <button class="blue">保存项目</button><button>备份当前</button><button>导入备份</button>
 <input hidden type="file" accept=".picstudio">
 </div>
 <p role="status"></p>
 <h3>最近项目</h3><div class="history"></div>`;
  document.body.append(modal);
  const [close, save, backup, upload] = modal.querySelectorAll("button");
  const [name, file] = modal.querySelectorAll("input");
  const list = modal.querySelector(".history"),
    note = modal.querySelector("[role=status]");
  let active = null,
    last = capture(),
    stateKey = JSON.stringify(last.state),
    savedProducts = null,
    restoring = false;
  let timer,
    pending,
    error = "",
    queue = Promise.resolve(),
    busy = false;
  function status(text, failed = false) {
    badge.textContent = text;
    button.title = failed ? error : active?.name || "项目管理";
    button.toggleAttribute("data-error", failed);
  }
  function flush() {
    clearTimeout(timer);
    if (!pending) return queue;
    const { project, snapshot } = pending;
    pending = null;
    queue = queue.then(async () => {
      try {
        await store(project, snapshot, savedProducts !== snapshot.products);
        if (project === active) {
          savedProducts = snapshot.products;
          error = "";
          if (!pending) status("已保存");
        }
      } catch (e) {
        if (project === active) {
          error = message(e);
          status("保存失败", true);
        }
      }
    });
    return queue;
  }
  function changed() {
    if (restoring) return;
    const snapshot = capture(),
      key = JSON.stringify(snapshot.state);
    if (snapshot.products === last.products && stateKey === key && !error)
      return;
    active ??= makeProject("示例项目");
    last = snapshot;
    stateKey = key;
    pending = { snapshot, project: active };
    status("保存中…");
    clearTimeout(timer);
    timer = setTimeout(flush, 500);
  }
  function newProject(title) {
    flush();
    active = makeProject(title || "未命名项目");
    savedProducts = null;
    stateKey = null;
    changed();
    flush();
  }
  function select(project, snapshot) {
    active = project;
    last = snapshot;
    savedProducts = snapshot.products;
    stateKey = JSON.stringify(snapshot.state);
    error = "";
    status(active ? "已保存" : "");
  }
  function apply(snapshot) {
    restoring = true;
    try {
      restore(snapshot);
    } finally {
      restoring = false;
    }
  }
  async function act(action) {
    if (busy) return;
    busy = true;
    modal.inert = true;
    note.textContent = "";
    try {
      await action();
    } catch (e) {
      note.textContent = message(e);
    } finally {
      busy = false;
      modal.inert = false;
    }
  }
  async function recent() {
    const [projects] = await transaction(["recent"], false, (s) => [
      s.getAll(),
    ]);
    list.textContent = projects.length ? "" : "暂无项目。";
    for (const project of projects.sort((a, b) => b.updated - a.updated)) {
      const row = document.createElement("div"),
        info = document.createElement("div"),
        title = document.createElement("strong"),
        meta = document.createElement("em");
      row.className = "entry";
      title.textContent =
        (active?.id === project.id ? "当前 · " : "") + project.name;
      meta.textContent = `${project.count} 款 · ${project.images} 张 · ${new Date(project.updated).toLocaleString()}`;
      info.append(title, meta);
      row.append(info);
      list.append(row);
      function action(text, fn) {
        const b = document.createElement("button");
        b.textContent = text;
        b.onclick = () => act(fn);
        row.append(b);
      }
      action("打开", async () => {
        if (error && !confirm("当前项目尚未保存，仍要切换？")) return;
        const snapshot = await load(project.id);
        apply(snapshot);
        select(project, snapshot);
        modal.close();
      });
      action("复制", async () => {
        await store(
          makeProject(project.name.slice(0, 56) + " 副本"),
          await load(project.id),
          true,
        );
        await recent();
      });
      action("删除", async () => {
        if (!confirm(`删除「${project.name}」及其本地原图？`)) return;
        await transaction(all, true, (...stores) =>
          stores.map((s) => s.delete(project.id)),
        );
        if (active?.id === project.id) {
          select(null, capture());
          name.value = "";
          note.textContent = "已删除，当前画布仍可另存。";
        }
        await recent();
      });
    }
  }
  button.onclick = () => {
    save.disabled = backup.disabled = name.disabled = !hasProject();
    name.value = active?.name || "";
    modal.showModal();
    act(async () => {
      await flush();
      await recent();
      note.textContent = error;
    });
  };
  close.onclick = () => modal.close();
  modal.oncancel = (e) => {
    if (busy) e.preventDefault();
  };
  save.onclick = () =>
    act(async () => {
      if (!name.value.trim()) throw Error("请填写项目名称。");
      const project = active
        ? { id: active.id, name: name.value.trim() }
        : makeProject(name.value);
      const snapshot = capture();
      await store(
        project,
        snapshot,
        !active || snapshot.products !== savedProducts,
      );
      select(project, snapshot);
      await recent();
      note.textContent = "已保存。";
    });
  backup.onclick = () =>
    act(() => {
      const title = name.value.trim() || "Pic Studio";
      const a = document.createElement("a");
      a.download = title.replace(/[\\/:*?"<>|]/g, "_") + ".picstudio";
      a.href = URL.createObjectURL(projectBackup(title, capture()));
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    });
  upload.onclick = () => file.click();
  file.onchange = () =>
    act(async () => {
      const input = file.files[0];
      file.value = "";
      if (!input) return;
      const { name: title, snapshot } = await readBackup(input);
      await detachFiles(snapshot.products);
      const project = makeProject(title),
        before = capture();
      apply(snapshot);
      try {
        await store(project, snapshot, true);
      } catch (e) {
        apply(before);
        throw e;
      }
      select(project, snapshot);
      modal.close();
    });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) flush();
  });
  window.addEventListener("pagehide", flush);
  return { changed, newProject };
}
