const key = "pic-studio.presets.v1";
const maxName = 48;
const record = (value) =>
  value && typeof value === "object" && !Array.isArray(value);

export function parsePresets(text, normalize = (settings) => settings) {
  const payload = JSON.parse(text, (field, value) => {
    if (["__proto__", "constructor", "prototype"].includes(field))
      throw Error("不支持的字段");
    return value;
  });
  if (payload?.version !== 1 || !Array.isArray(payload.presets))
    throw Error("预设格式错误");
  const names = new Set();
  return payload.presets.map((item) => {
    if (
      !record(item) ||
      typeof item.name !== "string" ||
      !record(item.settings)
    )
      throw Error("预设内容错误");
    const name = item.name.trim();
    if (!name || name.length > maxName || names.has(name))
      throw Error("预设名称无效或重复");
    names.add(name);
    return { name, settings: normalize(item.settings) };
  });
}

const encode = (presets) => JSON.stringify({ version: 1, presets });

export function setupPresets(container, capture, apply, onChange, normalize) {
  container.innerHTML = `
    <div style="display:flex;gap:6px">
      <input aria-label="预设名称" maxlength="${maxName}" placeholder="预设名称，如白底主图">
      <button type="button" style="flex:none">保存当前</button>
    </div>
    <select aria-label="选择预设"></select>
    <div style="display:flex;gap:5px;flex-wrap:wrap">
      <button type="button">应用</button>
      <button type="button">删除</button>
      <button type="button">导入</button>
      <button type="button">导出全部</button>
    </div>
    <input type="file" hidden accept=".json,application/json">
    <span role="status" style="color:#59657b;overflow-wrap:anywhere"></span>`;
  const [name, file] = container.querySelectorAll("input");
  const select = container.querySelector("select");
  const [save, use, remove, upload, download] =
    container.querySelectorAll("button");
  const notify = (message) =>
    (container.querySelector("span").textContent = message);
  let presets = [],
    projectMode = false;
  function refresh(selected) {
    select.replaceChildren();
    for (const item of presets) select.add(new Option(item.name, item.name));
    if (selected) select.value = selected;
    if (!presets.length) select.add(new Option("暂无预设", ""));
    select.disabled =
      use.disabled =
      remove.disabled =
      download.disabled =
        !presets.length;
  }
  function persist(next, selected, message) {
    try {
      if (!projectMode) localStorage.setItem(key, encode(next));
    } catch {
      notify("未保存，请检查浏览器存储权限或剩余空间。");
      return;
    }
    presets = next;
    refresh(selected);
    notify(message);
    onChange();
  }

  try {
    const stored = localStorage.getItem(key);
    if (stored) presets = parsePresets(stored, normalize);
    notify("预设保存在本浏览器，可导出 JSON 备份。");
  } catch {
    notify("无法读取本地预设，已暂停写入以保护原数据。");
    save.disabled = upload.disabled = true;
  }
  refresh();

  save.onclick = () => {
    const title = name.value.trim();
    if (!title) {
      notify("请填写预设名称。");
      name.focus();
      return;
    }
    const next = presets.slice();
    const index = next.findIndex((item) => item.name === title);
    if (index >= 0 && !confirm(`覆盖预设「${title}」？`)) return;
    const settings = structuredClone(capture());
    next[index >= 0 ? index : next.length] = { name: title, settings };
    persist(next, title, `已保存「${title}」`);
  };
  use.onclick = () => {
    const selected = presets[select.selectedIndex];
    apply(structuredClone(selected.settings));
    name.value = selected.name;
    notify(`已应用「${selected.name}」`);
  };
  remove.onclick = () => {
    const title = select.value;
    if (!confirm(`删除预设「${title}」？引用此预设的规则将失效。`)) return;
    persist(
      presets.filter((item) => item.name !== title),
      null,
      `已删除「${title}」`,
    );
  };
  upload.onclick = () => file.click();
  file.onchange = async () => {
    const [input] = file.files;
    if (!input) return;
    file.value = "";
    if (input.size > 8 * 1024 * 1024) return notify("预设文件不能超过 8 MB。");
    let incoming;
    try {
      incoming = parsePresets(await input.text(), normalize);
    } catch {
      notify("导入失败，请选择有效的 Pic Studio 预设文件。");
      return;
    }
    const existing = new Set(presets.map((item) => item.name));
    const fresh = incoming.filter((item) => !existing.has(item.name));
    if (!fresh.length) return notify("没有新预设，已跳过同名项。");
    persist(
      [...presets, ...fresh],
      fresh[0].name,
      `已导入 ${fresh.length} 项，跳过 ${incoming.length - fresh.length} 个同名项。`,
    );
  };
  download.onclick = () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(
      new Blob([encode(presets)], { type: "application/json" }),
    );
    a.download = "Pic-Studio-presets.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  };
  const read = () => presets.slice();
  read.set = (items) => {
    projectMode = true;
    presets = items;
    save.disabled = upload.disabled = false;
    name.value = "";
    refresh();
    notify("正在编辑此项目内的预设，可导出供其他项目使用。");
  };
  read.save = (title, settings) => {
    const clean = String(title || "").trim();
    if (!clean || clean.length > maxName) throw Error("预设名称无效");
    const next = presets.slice();
    const index = next.findIndex((item) => item.name === clean);
    if (index >= 0 && !confirm(`覆盖预设「${clean}」？`)) return false;
    next[index >= 0 ? index : next.length] = {
      name: clean,
      settings: normalize(structuredClone(settings)),
    };
    persist(next, clean, `已保存「${clean}」`);
    return true;
  };
  return read;
}
