import assert from "node:assert/strict";
import test from "node:test";
import { recognizeOriented } from "./orientation.js";

test("Score valid words and map their line boxes back to a non-square original", async (t) => {
  const saved = globalThis.document;
  t.after(() => {
    if (saved) globalThis.document = saved;
    else delete globalThis.document;
  });
  const canvas = { width: 100, height: 60 };
  globalThis.document = {
    createElement() {
      return {
        getContext: () => ({ translate() {}, rotate() {}, drawImage() {} }),
      };
    },
  };
  const boxes = [
    [10, 20, 30, 35],
    [25, 10, 40, 30],
    [70, 25, 90, 40],
    [20, 70, 35, 90],
  ];
  for (const correct of [0, 1, 2, 3]) {
    let call = 0;
    const worker = {
      async recognize(source) {
        const index = call++;
        assert.equal(source.width, index % 2 ? 60 : 100);
        assert.equal(source.height, index % 2 ? 100 : 60);
        const [x0, y0, x1, y1] = boxes[index];
        const line = {
          text: index === correct ? "Kit 432" : "=_.",
          confidence: index === correct ? 82 : 95,
          bbox: { x0, y0, x1, y1 },
        };
        return { data: { blocks: [{ paragraphs: [{ lines: [line] }] }] } };
      },
    };
    const data = await recognizeOriented(worker, canvas);
    const line = data.blocks[0].paragraphs[0].lines[0];
    assert.equal(line.rotation, correct * 90);
    assert.deepEqual(line.bbox, { x0: 10, y0: 20, x1: 30, y1: 35 });
    assert.equal(call, 4);
  }
});
