import { activeCleanup } from "./cleanup.js";

// Use the production renderer for every prefix, including rule-specific overrides.
const names = {
  subject: "商品主体",
  ocr: "文字替换",
  text: "文字图层",
  logo: "品牌 Logo",
  layers: "附加图层",
};
export async function showSteps({ p, i, d, name }, render) {
  const modal = document.createElement("dialog");
  modal.className = "step-preview";
  modal.innerHTML =
    '<form method="dialog"><button>关闭</button></form><h2>流程预览</h2><p></p><div></div>';
  modal.querySelector("p").textContent =
    p.files[i].name + " · " + name + " · " + d.format.toUpperCase();
  const grid = modal.querySelector("div");
  document.body.append(modal);
  modal.onclose = () => modal.remove();
  modal.showModal();
  if (activeCleanup(d.cleanup)) {
    const card = document.createElement("figure");
    const caption = document.createElement("figcaption");
    caption.textContent = "00  清理原图多余信息（预处理）";
    card.append(caption);
    grid.append(card);
    try {
      const c = await render(p, i, d, { cleanedOnly: true });
      const img = new Image();
      img.alt = caption.textContent;
      img.src = c.toDataURL("image/png");
      c.width = 0;
      card.prepend(img);
    } catch (e) {
      caption.append(" · " + e.message);
    }
  }
  for (let n = 0; n <= d.workflow.length; n++) {
    if (!modal.open) break;
    const card = document.createElement("figure");
    const caption = document.createElement("figcaption");
    caption.textContent =
      n + "  " + (n ? names[d.workflow[n - 1]] : "画布背景");
    card.append(caption);
    grid.append(card);
    try {
      const c = await render(p, i, { ...d, workflow: d.workflow.slice(0, n) });
      const img = new Image();
      img.alt = caption.textContent;
      img.src = c.toDataURL("image/png");
      c.width = 0;
      card.prepend(img);
    } catch (e) {
      caption.append(" · " + e.message);
      break;
    }
  }
}
