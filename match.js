export function match([header, ...rows], files) {
  const keys = header.map((v) =>
    String(v ?? "")
      .trim()
      .replace(/^sku$/i, "SKU"),
  );
  if (!keys.some((k) => ["SKU", "货号", "文件夹名称", "文件夹"].includes(k)))
    throw Error("缺少匹配列");
  const products = [],
    errors = [];
  for (const row of rows) {
    const data = Object.fromEntries(
      keys.map((k, i) => [k, String(row[i] ?? "").trim()]),
    );
    const ids = [data.SKU, data.货号, data.文件夹名称, data.文件夹].filter(
      Boolean,
    );
    if (!ids.length) {
      errors.push("缺少编号：" + row.join(" "));
      continue;
    }
    data.SKU = ids[0];
    products.push({ data, ids: ids.map((x) => x.toLowerCase()), files: [] });
  }
  for (const f of files
    .filter((f) => /\.(png|jpe?g|webp)$/i.test(f.name))
    .sort((a, b) =>
      a.webkitRelativePath.localeCompare(b.webkitRelativePath, undefined, {
        numeric: true,
      }),
    )) {
    const dirs = f.webkitRelativePath.toLowerCase().split("/").slice(0, -1);
    const stem = f.name.toLowerCase().replace(/\.[^.]+$/, "");
    const hits = products.filter((p) =>
      p.ids.some(
        (id) =>
          dirs.includes(id) ||
          stem === id ||
          (stem.startsWith(id) && /^[-_ .(（]/.test(stem.slice(id.length))),
      ),
    );
    if (hits.length === 1) hits[0].files.push(f);
    else
      errors.push(
        (hits.length ? "匹配冲突：" : "未匹配：") + f.webkitRelativePath,
      );
  }
  for (const p of products)
    if (!p.files.length) errors.push("缺图：" + p.data.SKU);
  return { products: products.filter((p) => p.files.length), errors };
}
