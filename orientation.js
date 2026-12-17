// Rotate only the recognition input; all returned boxes use the original pixels.
function rotate(canvas, angle) {
  if (angle === 0) return canvas;
  const output = document.createElement("canvas");
  const swap = angle % 180 !== 0;
  output.width = swap ? canvas.height : canvas.width;
  output.height = swap ? canvas.width : canvas.height;
  const ctx = output.getContext("2d");
  ctx.translate(output.width / 2, output.height / 2);
  ctx.rotate((angle * Math.PI) / 180);
  ctx.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
  return output;
}

function remap({ x0, y0, x1, y1 }, angle, w, h) {
  switch (angle) {
    case 90:
      return { x0: y0, y0: h - x1, x1: y1, y1: h - x0 };
    case 180:
      return { x0: w - x1, y0: h - y1, x1: w - x0, y1: h - y0 };
    case 270:
      return { x0: w - y1, y0: x0, x1: w - y0, y1: x1 };
    default:
      return { x0, y0, x1, y1 };
  }
}

function restore(node, angle, w, h) {
  if (node.bbox) node.bbox = remap(node.bbox, angle, w, h);
  for (const key of ["blocks", "paragraphs", "lines", "words", "symbols"]) {
    for (const child of node[key] || []) {
      if (key === "lines") child.rotation = angle;
      restore(child, angle, w, h);
    }
  }
}

// Sparse text frequently returns punctuation and isolated high-confidence
// characters on sideways images. Reward coherent, confident tokens instead.
function score(data) {
  let value = 0;
  for (const block of data.blocks || [])
    for (const para of block.paragraphs)
      for (const line of para.lines) {
        for (const word of line.words?.length ? line.words : [line]) {
          const length = (word.text.match(/[\p{L}\p{N}]/gu) || []).length;
          const confidence =
            word.confidence ?? line.confidence ?? data.confidence ?? 0;
          value +=
            Math.max(0, confidence - 50) *
            (length === 1 ? 0.25 : Math.min(length, 12));
        }
      }
  return value;
}

export async function recognizeOriented(worker, canvas) {
  let best,
    angle,
    high = -1;
  for (const degrees of [0, 90, 180, 270]) {
    const rotated = rotate(canvas, degrees);
    try {
      const { data } = await worker.recognize(rotated, {}, { blocks: true });
      const value = score(data);
      if (value > high) {
        high = value;
        best = data;
        angle = degrees;
      }
    } finally {
      if (rotated !== canvas) rotated.width = 0;
    }
  }
  restore(best, angle, canvas.width, canvas.height);
  return best;
}
