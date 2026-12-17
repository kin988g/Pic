let worker;
let counter = 0;
const pending = new Map();
const masks = new WeakMap();

function predict(rgba) {
  if (!worker) {
    worker = new Worker(new URL("./cutout.worker.js", import.meta.url), {
      type: "module",
    });
    worker.onmessage = ({ data: { id, error, alpha } }) => {
      const job = pending.get(id);
      pending.delete(id);
      if (error) job.reject(new Error(error));
      else job.resolve(alpha);
    };
    worker.onerror = () => {
      worker.terminate();
      worker = null;
      for (const job of pending.values())
        job.reject(new Error("无法加载抠图引擎"));
      pending.clear();
    };
  }
  return new Promise((resolve, reject) => {
    const id = counter++;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, rgba }, [rgba.buffer]);
  });
}

export async function cutout(file) {
  const img = new Image(),
    url = URL.createObjectURL(file);
  img.src = url;
  try {
    await img.decode();
  } finally {
    URL.revokeObjectURL(url);
  }
  const size = 320,
    mask = document.createElement("canvas");
  mask.width = mask.height = size;
  const ctx = mask.getContext("2d");
  if (!masks.has(file)) {
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, size, size);
    ctx.drawImage(img, 0, 0, size, size);
    const rgba = ctx.getImageData(0, 0, size, size).data;
    masks.set(
      file,
      predict(rgba).catch((e) => {
        masks.delete(file);
        throw e;
      }),
    );
  }
  const alpha = await masks.get(file);
  const matte = ctx.createImageData(size, size);
  for (let i = 0; i < alpha.length; i++) matte.data[4 * i + 3] = alpha[i];
  ctx.putImageData(matte, 0, 0);
  const output = document.createElement("canvas");
  output.width = img.naturalWidth;
  output.height = img.naturalHeight;
  const g = output.getContext("2d");
  g.drawImage(img, 0, 0);
  g.globalCompositeOperation = "destination-in";
  g.imageSmoothingQuality = "high";
  g.drawImage(mask, 0, 0, output.width, output.height);
  g.globalCompositeOperation = "source-over";
  return output;
}
