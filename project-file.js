import { demo } from "./demo.js";
// One bounded JSON manifest followed by the original bytes, in product order.
// Blob slices avoid inflating every photo into memory or extracting paths.
const signature = "PICS001:";
const limit = 32 * 1024 * 1024;
const invalid = () => {
  throw Error("项目备份格式无效、版本不匹配或文件不完整。");
};
const object = (v) => v && typeof v === "object" && !Array.isArray(v);

export function projectBackup(name, { products, state }) {
  const bytes = [];
  const rows = products.map(({ data, files }) => ({
    data,
    files: files.map((file) => {
      bytes.push(file);
      return {
        name: file.name,
        type: file.type,
        size: file.size,
        lastModified: file.lastModified,
        path: file.webkitRelativePath || "",
      };
    }),
  }));
  const manifest = new Blob([JSON.stringify({ name, state, products: rows })]);
  if (manifest.size > limit) throw Error("项目配置超过 32 MB，无法生成备份。");
  const length = new DataView(new ArrayBuffer(4));
  length.setUint32(0, manifest.size);
  return new Blob([signature, length, manifest, ...bytes], {
    type: "application/octet-stream",
  });
}

export function withPath(file, path) {
  if (path && file.webkitRelativePath !== path)
    Object.defineProperty(file, "webkitRelativePath", {
      value: path,
      configurable: true,
    });
  return file;
}

export async function readBackup(blob) {
  if (blob.size < 12 || (await blob.slice(0, 8).text()) !== signature)
    invalid();
  const length = new DataView(await blob.slice(8, 12).arrayBuffer()).getUint32(
    0,
  );
  let offset = 12 + length;
  if (length > limit || offset > blob.size) invalid();
  const doc = JSON.parse(await blob.slice(12, offset).text(), (key, v) => {
    if (["__proto__", "constructor", "prototype"].includes(key)) invalid();
    return v;
  });
  if (
    !object(doc) ||
    typeof doc.name !== "string" ||
    !doc.name.trim() ||
    !object(doc.state) ||
    !Array.isArray(doc.products) ||
    !doc.products.length
  )
    invalid();
  const products = doc.products.map(({ data, files }) => {
    if (
      !object(data) ||
      !data.SKU ||
      Object.values(data).some((v) => typeof v !== "string") ||
      !Array.isArray(files) ||
      !files.length
    )
      invalid();
    return {
      data,
      files: files.map(({ name, size, type, lastModified, path }) => {
        if (
          typeof name !== "string" ||
          /[\\/\x00-\x1f]/.test(name) ||
          !Number.isSafeInteger(size) ||
          size < 0 ||
          offset + size > blob.size ||
          !Number.isSafeInteger(lastModified) ||
          typeof path !== "string"
        )
          invalid();
        const mime = {
          jpg: "image/jpeg",
          jpeg: "image/jpeg",
          png: "image/png",
          webp: "image/webp",
          svg: "image/svg+xml",
        }[name.split(".").pop().toLowerCase()];
        if (typeof mime !== "string" || (type && type !== mime)) invalid();
        const file = new File([blob.slice(offset, offset + size)], name, {
          type: mime,
          lastModified,
        });
        offset += size;
        return withPath(file, path);
      }),
    };
  });
  if (offset !== blob.size) invalid();
  // The editor only generates SVG for its bundled demonstration graphics.
  const svg = products
    .flatMap((p) => p.files)
    .filter((file) => file.type === "image/svg+xml");
  if (svg.length) {
    const allowed = new Set(
      await Promise.all(demo.flatMap((p) => p.files.map((f) => f.text()))),
    );
    for (const file of svg)
      if (file.size > 65536 || !allowed.has(await file.text())) invalid();
  }
  return { name: doc.name, snapshot: { state: doc.state, products } };
}

// Files picked from disk may retain their backing path even after IDB storage.
// Copy bytes before saving so moving a source directory cannot break recovery.
export async function detachFiles(products, progress = () => {}) {
  const jobs = products.flatMap((p) =>
    p.files.map((file, i) => ({ p, file, i })),
  );
  let index = 0,
    done = 0;
  async function copy() {
    while (index < jobs.length) {
      const { p, file, i } = jobs[index++];
      const bytes = await file.arrayBuffer();
      p.files[i] = withPath(
        new File([bytes], file.name, {
          type: file.type,
          lastModified: file.lastModified,
        }),
        file.webkitRelativePath,
      );
      progress(++done, jobs.length);
    }
  }
  await Promise.all(Array.from({ length: 4 }, copy));
}
