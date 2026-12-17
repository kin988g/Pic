const aliases = {
  SKU: [
    "SKU",
    "商品SKU",
    "产品SKU",
    "SKU编码",
    "SKU编号",
    "商家SKU",
    "卖家SKU",
    "商家编码",
    "Seller SKU",
    "SKU ID",
    "Variant SKU",
    "Stock Keeping Unit",
  ],
  货号: [
    "货号",
    "商品货号",
    "产品货号",
    "款号",
    "型号",
    "商品编号",
    "产品编号",
    "商品编码",
    "产品编码",
    "Product ID",
    "Item ID",
    "Item No",
    "Article No",
    "Item Number",
    "Product Code",
    "Item Code",
    "Model",
    "Part Number",
    "SPU",
  ],
  文件夹名称: [
    "文件夹名称",
    "文件夹名",
    "文件夹",
    "图片文件夹",
    "图片目录",
    "目录名",
    "Folder",
    "Folder Name",
    "Image Folder",
    "Directory",
    "Directory Name",
  ],
  商品名称: [
    "商品名称",
    "产品名称",
    "商品名",
    "产品名",
    "品名",
    "商品标题",
    "标题",
    "名称",
    "Product Name",
    "Product Title",
    "Item Name",
    "Name",
    "Title",
  ],
};
export const fields = Object.keys(aliases);
const text = (v) => String(v ?? "").trim();
const fold = (v) => text(v).normalize("NFKC").toLowerCase();
const headerKey = (v) => fold(v).replace(/[\s._#\-/:：]/gu, "");
export function detectColumns(header) {
  const keys = header.map(headerKey);
  return Object.fromEntries(
    fields.map((field) => {
      for (const alias of aliases[field]) {
        const index = keys.indexOf(headerKey(alias));
        if (index >= 0) return [field, index];
      }
      return [field, -1];
    }),
  );
}
export function hasIdentifier(mapping) {
  return fields.slice(0, 3).some((field) => mapping[field] >= 0);
}
export function detectHeader(rows) {
  const found = rows
    .slice(0, 20)
    .findIndex((row) => hasIdentifier(detectColumns(row)));
  return found < 0 ? 0 : found;
}

// Preserve the exact code for display/export. Equivalent numeric keys can
// produce multiple candidates, which must be resolved explicitly.
function identifier(v) {
  return fold(v)
    .replace(/^(\d+)\.0+$/, "$1")
    .replace(/^0+(?=\d+$)/, "")
    .replace(/[\s_.\-–—]+/gu, "-");
}
const boundary =
  /[\s_.\-–—()[\]【】#]+|(?=主图|副图|细节图|详情图|尺寸图|正面|背面|侧面)/gu;
function imageKeys(file) {
  const path = file.webkitRelativePath || file.name;
  const keys = new Set(path.split("/").slice(0, -1).map(identifier));
  const stem = fold(file.name.replace(/\.[^.]+$/, ""));
  keys.add(identifier(stem));
  for (const token of stem.matchAll(boundary)) {
    if (token.index > 0) keys.add(identifier(stem.slice(0, token.index)));
  }
  return keys;
}
export function planMatch(
  [header, ...rows],
  files,
  mapping = detectColumns(header || []),
) {
  if (!header || !hasIdentifier(mapping)) throw Error("缺少匹配列");
  const products = [],
    errors = [],
    index = new Map();
  const keys = header.map(text);
  rows.forEach((row, i) => {
    if (!row.some((v) => text(v))) return;
    const data = Object.fromEntries(
      keys.flatMap((k, j) => (k ? [[k, text(row[j])]] : [])),
    );
    for (const field of fields) {
      if (mapping[field] >= 0) data[field] = text(row[mapping[field]]);
    }
    const cols = fields
      .slice(0, 3)
      .map((field) => mapping[field])
      .filter((col) => col >= 0);
    if (
      cols.some(
        (col) =>
          typeof row[col] === "number" && !Number.isSafeInteger(row[col]),
      )
    ) {
      errors.push("编号精度异常，请改用文本：" + row.join(" "));
      return;
    }
    const raw = cols.map((col) => text(row[col])).filter(Boolean);
    if (!raw.length) {
      errors.push("缺少编号：" + row.join(" "));
      return;
    }
    data.SKU = raw[0];
    const ids = [...new Set(raw.map(identifier))];
    for (const id of ids) {
      if (!index.has(id)) index.set(id, []);
      index.get(id).push(products.length);
    }
    products.push({ data, ids, row: i + 2 });
  });
  const path = (f) => f.webkitRelativePath || f.name;
  const entries = Array.from(files)
    .filter((f) => /\.(png|jpe?g|webp)$/i.test(f.name))
    .sort((a, b) =>
      path(a).localeCompare(path(b), undefined, { numeric: true }),
    )
    .map((file) => {
      const hits = [
        ...new Set([...imageKeys(file)].flatMap((k) => index.get(k) || [])),
      ];
      return { file, hits, selected: hits.length === 1 ? hits[0] : -1 };
    });
  return { products, entries, errors };
}
export function finishMatch(plan) {
  const products = plan.products.map(({ data, ids }) => ({
    data,
    ids,
    files: [],
  }));
  const errors = plan.errors.slice();
  for (const { file, hits, selected } of plan.entries) {
    if (products[selected]) products[selected].files.push(file);
    else
      errors.push(
        (hits.length > 1
          ? "匹配冲突："
          : hits.length
            ? "已跳过："
            : "未匹配：") + (file.webkitRelativePath || file.name),
      );
  }
  for (const p of products)
    if (!p.files.length) errors.push("缺图：" + p.data.SKU);
  return { products: products.filter((p) => p.files.length), errors };
}
export function match(rows, files) {
  return finishMatch(planMatch(rows.slice(detectHeader(rows)), files));
}
