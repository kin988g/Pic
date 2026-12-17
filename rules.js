const key = "picstudio.rules.v1";
const conditions = {
  main: "主图（第 1 张）",
  secondary: "副图（第 2 张起）",
  index: "图片序号等于",
  filename: "文件名包含",
  field: "商品字段等于",
};

function valid(rule) {
  if (
    !rule ||
    !Object.hasOwn(conditions, rule.kind) ||
    typeof rule.name !== "string" ||
    !rule.name
  )
    return false;
  if (
    rule.kind === "field" &&
    (typeof rule.field !== "string" || !rule.field.trim())
  )
    return false;
  if (rule.kind === "main" || rule.kind === "secondary") return true;
  if (typeof rule.value !== "string" || !rule.value.trim()) return false;
  return rule.kind !== "index" || /^[1-9]\d*$/.test(rule.value);
}

function matches(rule, p, i) {
  switch (rule.kind) {
    case "main":
      return i === 0;
    case "secondary":
      return i > 0;
    case "index":
      return i + 1 === Number(rule.value);
    case "filename":
      return p.files[i].name.toLowerCase().includes(rule.value.toLowerCase());
    case "field":
      return (
        Object.hasOwn(p.data, rule.field) &&
        String(p.data[rule.field]).trim() === rule.value
      );
    default:
      return false;
  }
}

export function resolveRule(rules, presets, p, i) {
  for (const rule of rules) {
    if (!valid(rule) || rule.disabled || !matches(rule, p, i)) continue;
    const preset = presets.find((item) => item.name === rule.name);
    if (preset) return preset;
  }
  return null;
}

export function setupRules(container, getPresets, refresh) {
  container.innerHTML = `
    <strong>按条件应用预设</strong>
    <small>按顺序应用首条匹配的有效规则。未命中时使用当前设置。</small>
    <div data-list style="min-width:0"></div>
    <label>条件<select aria-label="规则条件"></select></label>
    <input placeholder="Excel 列名，如 分类" aria-label="商品字段">
    <input aria-label="条件值">
    <label>预设<select aria-label="目标预设"></select></label>
    <button type="button">＋ 添加规则</button>
    <small role="status" hidden></small>`;
  const [kind, target] = container.querySelectorAll("select");
  const [field, value] = container.querySelectorAll("input");
  const list = container.querySelector("[data-list]");
  const add = container.querySelector("button");
  const notice = container.querySelector("[role=status]");
  function warn(message) {
    notice.textContent = message;
    notice.hidden = !message;
  }
  let rules = [];
  try {
    const saved = JSON.parse(localStorage.getItem(key) || "[]");
    rules = saved.filter(valid);
  } catch {
    warn("无法读取本地规则。");
  }
  // Changes here configure a draft until the user adds it.
  container.addEventListener("input", (e) => e.stopPropagation());
  for (const [type, label] of Object.entries(conditions))
    kind.add(new Option(label, type));
  kind.onchange = () => {
    field.hidden = kind.value !== "field";
    value.hidden = ["main", "secondary"].includes(kind.value);
    value.value = "";
    value.placeholder =
      {
        index: "从 1 开始的正整数",
        filename: "文件名片段，如 detail",
        field: "字段值，如 积木",
      }[kind.value] || "";
  };
  kind.onchange();
  function save() {
    try {
      localStorage.setItem(key, JSON.stringify(rules));
      warn("");
    } catch {
      warn("本地存储不可用，规则仅在本次会话生效。");
    }
    update();
    refresh();
  }
  add.onclick = () => {
    const rule = {
      kind: kind.value,
      field: field.hidden ? "" : field.value.trim(),
      value: value.value.trim(),
      name: target.value,
    };
    if (!valid(rule)) return warn("请填写条件，序号须为正整数。");
    rules.push(rule);
    save();
  };
  function update() {
    const presets = getPresets();
    const previous = target.value;
    target.replaceChildren(...presets.map((p) => new Option(p.name, p.name)));
    if (presets.some((p) => p.name === previous)) target.value = previous;
    if (!presets.length) target.add(new Option("请先保存预设", ""));
    add.disabled = target.disabled = !presets.length;
    list.replaceChildren();
    list.hidden = !rules.length;
    rules.forEach((rule, i) => {
      const row = document.createElement("div");
      row.style.cssText =
        "display:flex;align-items:center;gap:6px;margin:6px 0";
      const toggle = document.createElement("input");
      toggle.type = "checkbox";
      toggle.checked = !rule.disabled;
      toggle.setAttribute("aria-label", "启用规则 " + (i + 1));
      toggle.onchange = () => {
        rule.disabled = !toggle.checked;
        save();
      };
      const text = document.createElement("span");
      text.style.cssText = "flex:1;overflow-wrap:anywhere";
      const condition =
        rule.kind === "field" ? rule.field + " = " : conditions[rule.kind];
      text.textContent = condition + (rule.value || "") + " → " + rule.name;
      if (!presets.some((p) => p.name === rule.name)) {
        text.textContent += "（预设缺失，已跳过）";
        text.style.color = "#ae531b";
      }
      row.append(toggle, text);
      function action(label, title, run) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = label;
        button.title = title;
        button.style.padding = "4px 7px";
        button.onclick = () => {
          run();
          save();
        };
        row.append(button);
      }
      if (i)
        action("↑", "提高优先级", () => {
          [rules[i - 1], rules[i]] = [rule, rules[i - 1]];
        });
      action("×", "删除规则", () => rules.splice(i, 1));
      list.append(row);
    });
  }
  update();
  return { update, resolve: (p, i) => resolveRule(rules, getPresets(), p, i) };
}
