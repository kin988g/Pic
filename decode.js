// Drawing an <img> of a camera photo decodes it again on every use, which
// costs about a second per preview at 48 MP. Decode to a bitmap once, bounded
// above the largest output (2000 px at 120 % scale), and keep the latest two.
const limit = 3072;
const recent = new Map();

async function element(file) {
  const img = new Image(),
    url = URL.createObjectURL(file);
  img.src = url;
  try {
    await img.decode();
  } finally {
    URL.revokeObjectURL(url);
  }
  return img;
}

async function bitmap(file) {
  // createImageBitmap rejects SVG; the bundled demo graphics are small.
  if (file.type === "image/svg+xml") return element(file);
  const full = await createImageBitmap(file, { imageOrientation: "from-image" });
  const k = limit / Math.max(full.width, full.height);
  if (k >= 1) return full;
  try {
    return await createImageBitmap(full, {
      resizeWidth: Math.max(1, Math.round(full.width * k)),
      resizeHeight: Math.max(1, Math.round(full.height * k)),
      resizeQuality: "high",
    });
  } finally {
    full.close();
  }
}

export function decodePhoto(file) {
  let job = recent.get(file);
  recent.delete(file);
  if (!job) {
    job = bitmap(file);
    job.catch(() => recent.get(file) === job && recent.delete(file));
  }
  recent.set(file, job);
  while (recent.size > 2) recent.delete(recent.keys().next().value);
  return job;
}
