const bgStyles = new Set(["solid", "radial-light", "radial-dark"]);

export function normalizeBgStyle(value) {
  return bgStyles.has(value) ? value : "solid";
}

export function drawBackground(ctx, s, bg, bgStyle = "solid") {
  const style = normalizeBgStyle(bgStyle);
  if (style === "solid" || typeof ctx.createRadialGradient !== "function") {
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, s, s);
    return;
  }
  const light = style === "radial-light";
  const cx = s * 0.5;
  const cy = s * (light ? 0.5 : 0.52);
  const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, s * 0.78);
  if (light) {
    grad.addColorStop(0, "#f3f5f9");
    grad.addColorStop(1, "#dfe3e9");
  } else {
    grad.addColorStop(0, "#2b2f36");
    grad.addColorStop(1, "#181a1f");
  }
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, s, s);
}

// Unified 1024x1024 grid constants:
// - Safe horizontal margin: 64px (0.0625) on both sides, content width 896px (0.875)
// - Locked CIKR logo: width 13% (~133px), right margin 64px, top y=66px
//   Default top-right in main.js is (0.96*s - w, 0.04*s); offset [-0.0225, 0.0245] locks it at right=960, top=66.
const LOCKED_LOGO_OFFSET = [-0.0225, 0.0245];
const ORANGE_BAR_W = 96 / 1024;
const ORANGE_BAR_H = 9 / 1024;
const ORANGE_BAR_X = (64 + 48) / 1024;

function textLayer({
  text,
  left,
  y,
  width,
  font,
  color,
  weight = "700",
  align = "left",
}) {
  return {
    type: "text",
    visible: true,
    locked: false,
    rotation: 0,
    x: left + width / 2,
    y,
    width,
    height: 0.1,
    font,
    opacity: 1,
    color,
    align,
    weight,
    text,
  };
}

function barLayer({ x, y, width, height, color, locked = false }) {
  return {
    type: "shape",
    shape: "rect",
    visible: true,
    locked,
    rotation: 0,
    x,
    y,
    width,
    height,
    font: 0.05,
    opacity: 1,
    color,
  };
}

function buildInfoTableLayers() {
  const left = 64 / 1024;
  const valLeft = 358 / 1024;
  const keyW = 280 / 1024;
  const valW = (960 - 358) / 1024;
  const rows = [
    ["Piston Rack", "Iron-based injection molded, Ti-plated"],
    ["Piston Sleeve", "Toughened PA66"],
    ["Piston Head", "PA66"],
    ["O-Ring", "NBR (Nitrile Butadiene Rubber)"],
  ];
  const layers = [
    barLayer({
      x: ORANGE_BAR_X,
      y: 48.5 / 1024,
      width: ORANGE_BAR_W,
      height: ORANGE_BAR_H,
      color: "#ff7414",
      locked: true,
    }),
    textLayer({
      text: "Materials",
      left,
      y: 95 / 1024,
      width: 0.66,
      font: 72 / 1024,
      color: "#181a1d",
      weight: "900",
    }),
    barLayer({
      x: 0.5,
      y: 148 / 1024,
      width: 0.875,
      height: 2 / 1024,
      color: "#666c76",
      locked: true,
    }),
  ];
  const startY = 148;
  const rowH = 64;
  rows.forEach(([k, v], i) => {
    const centerY = (startY + i * rowH + rowH / 2) / 1024;
    const lineY = (startY + (i + 1) * rowH) / 1024;
    layers.push(
      textLayer({
        text: k,
        left,
        y: centerY,
        width: keyW,
        font: 30 / 1024,
        color: "#1c1f23",
        weight: "700",
      }),
      textLayer({
        text: v,
        left: valLeft,
        y: centerY,
        width: valW,
        font: 29 / 1024,
        color: "#30343a",
        weight: "600",
      }),
      barLayer({
        x: 0.5,
        y: lineY,
        width: 0.875,
        height: (i === rows.length - 1 ? 2 : 1.5) / 1024,
        color: i === rows.length - 1 ? "#666c76" : "#bcc2cc",
        locked: true,
      }),
    );
  });
  return layers;
}

export const builtinTemplates = [
  {
    id: "cikr-info-light",
    name: "CIKR 信息表 · 浅底",
    summary: "字较多（参数表 / 材质拆解 · 1024 浅雾银渐变）",
    build(base, logoData = "") {
      return {
        ...base,
        size: "1024",
        scale: "58",
        mode: "ai",
        trim: true,
        bg: "#eff1f5",
        bgStyle: "radial-light",
        title: "",
        cover: false,
        format: "jpeg",
        corner: "右上",
        width: "13",
        logoData: logoData || base.logoData || "",
        offset: {
          subject: [0, 0.21],
          text: [0, 0],
          logo: [...LOCKED_LOGO_OFFSET],
        },
        shadow: {
          ...(base.shadow || {}),
          on: true,
          strength: 0.2,
          blur: 0.35,
          offsetX: 0,
        },
        defringe: { strength: 0, halo: 0 },
        layers: buildInfoTableLayers(),
      };
    },
  },
  {
    id: "cikr-visual-dark",
    name: "CIKR 视觉大标题 · 深底",
    summary: "字较少（质感 / 表面特写 · 1024 深石墨渐变）",
    build(base, logoData = "") {
      const left = 64 / 1024;
      return {
        ...base,
        size: "1024",
        scale: "78",
        mode: "ai",
        trim: true,
        bg: "#1e2025",
        bgStyle: "radial-dark",
        title: "",
        cover: false,
        format: "jpeg",
        corner: "右上",
        width: "13",
        logoData: logoData || base.logoData || "",
        offset: {
          subject: [0.11, 0.07],
          text: [0, 0],
          logo: [...LOCKED_LOGO_OFFSET],
        },
        shadow: {
          ...(base.shadow || {}),
          on: false,
        },
        defringe: { strength: 0.45, halo: 0.4 },
        layers: [
          barLayer({
            x: ORANGE_BAR_X,
            y: 70.5 / 1024,
            width: ORANGE_BAR_W,
            height: ORANGE_BAR_H,
            color: "#ff7414",
            locked: true,
          }),
          textLayer({
            text: "Ribbed\nExterior",
            left,
            y: 186 / 1024,
            width: 0.44,
            font: 78 / 1024,
            color: "#ffffff",
            weight: "900",
          }),
        ],
      };
    },
  },
  {
    id: "cikr-visual-light",
    name: "CIKR 视觉大标题 · 浅底",
    summary: "字较少（材质 / 多规格对比 · 1024 浅雾银渐变）",
    build(base, logoData = "") {
      const left = 64 / 1024;
      return {
        ...base,
        size: "1024",
        scale: "76",
        mode: "ai",
        trim: true,
        bg: "#eff1f5",
        bgStyle: "radial-light",
        title: "",
        cover: false,
        format: "jpeg",
        corner: "右上",
        width: "13",
        logoData: logoData || base.logoData || "",
        offset: {
          subject: [0, 0.14],
          text: [0, 0],
          logo: [...LOCKED_LOGO_OFFSET],
        },
        shadow: {
          ...(base.shadow || {}),
          on: true,
          strength: 0.2,
          blur: 0.35,
          offsetX: 0,
        },
        defringe: { strength: 0, halo: 0 },
        layers: [
          barLayer({
            x: ORANGE_BAR_X,
            y: 70.5 / 1024,
            width: ORANGE_BAR_W,
            height: ORANGE_BAR_H,
            color: "#ff7414",
            locked: true,
          }),
          textLayer({
            text: "Six Variants",
            left,
            y: 146 / 1024,
            width: 0.68,
            font: 78 / 1024,
            color: "#181a1d",
            weight: "900",
          }),
          textLayer({
            text: "Options shown for comparison",
            left,
            y: 218 / 1024,
            width: 0.72,
            font: 31 / 1024,
            color: "#3d4249",
            weight: "600",
          }),
        ],
      };
    },
  },
];

let cachedLogo = null;

export async function loadCikrLogo() {
  if (cachedLogo) return cachedLogo;
  const res = await fetch("./cikr-logo.png");
  if (!res.ok) throw Error("无法加载内置 CIKR Logo");
  const blob = await res.blob();
  cachedLogo = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
  return cachedLogo;
}

export function setupTemplates(container, capture, apply, savePreset) {
  container.innerHTML = `<div class="template-list"></div><span role="status" style="color:#59657b;overflow-wrap:anywhere"></span>`;
  const list = container.querySelector(".template-list");
  const status = container.querySelector("span");
  for (const tpl of builtinTemplates) {
    const card = document.createElement("div");
    card.className = "template-card";
    card.innerHTML = `<strong></strong><small></small><div class="template-actions"><button type="button">套用</button><button type="button">存为预设</button></div>`;
    card.querySelector("strong").textContent = tpl.name;
    card.querySelector("small").textContent = tpl.summary;
    const [useBtn, saveBtn] = card.querySelectorAll("button");
    async function resolveSettings() {
      let logoData = "";
      try {
        logoData = await loadCikrLogo();
      } catch {
        logoData = "";
      }
      return tpl.build(structuredClone(capture()), logoData);
    }
    useBtn.onclick = async () => {
      try {
        const settings = await resolveSettings();
        apply(settings);
        status.textContent = `已套用「${tpl.name}」，可在图层中修改文字或绑定 {Excel字段}。`;
      } catch (e) {
        status.textContent = e.message || "套用失败";
      }
    };
    saveBtn.onclick = async () => {
      try {
        const settings = await resolveSettings();
        savePreset(tpl.name, settings);
        status.textContent = `已存入预设「${tpl.name}」，可在下方规则中按图位自动套用。`;
      } catch (e) {
        status.textContent = e.message || "保存预设失败";
      }
    };
    list.append(card);
  }
}
