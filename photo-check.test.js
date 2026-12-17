import test from "node:test";
import assert from "node:assert/strict";
import { inspectPhoto } from "./photo-check.js";

function pixels(fn) {
  const data = new Uint8ClampedArray(100 * 100 * 4);
  for (let y = 0; y < 100; y++) {
    for (let x = 0; x < 100; x++) {
      const v = fn(x, y);
      if (v !== null) data.set([v, v, v, 255], 4 * (y * 100 + x));
    }
  }
  return data;
}
const body = (x, y) => x >= 20 && x < 60 && y >= 20 && y < 80;
const part = (x, y) => x >= 75 && x < 82 && y >= 40 && y < 47;
const cut = pixels((x, y) => (body(x, y) ? 70 : null));
const set = pixels((x, y) => (body(x, y) || part(x, y) ? 70 : null));

test("白底与透明图上漏掉分离配件会告警，保留配件时不报警", () => {
  for (const bg of [null, 245]) {
    const src = pixels((x, y) => (body(x, y) || part(x, y) ? 70 : bg));
    assert.match(inspectPhoto(src, 100, 100, cut).join(), /配件/);
    assert.deepEqual(inspectPhoto(src, 100, 100, set), []);
  }
});
test("忽略浅色投影、灰尘与复杂背景，不把透明素材判为欠曝", () => {
  for (const bg of [90, 245]) {
    const src = pixels((x, y) =>
      body(x, y) || (x === 3 && y === 3) ? 70 : part(x, y) ? bg - 40 : bg,
    );
    assert.deepEqual(inspectPhoto(src, 100, 100, cut), []);
  }
  assert.deepEqual(
    inspectPhoto(
      pixels((x, y) => (body(x, y) ? 0 : null)),
      100,
      100,
    ),
    [],
  );
  assert.match(
    inspectPhoto(
      set,
      100,
      100,
      pixels(() => null),
    ).join(),
    /未检测/,
  );
});
test("识别严重剪切，避免普通白底和小型黑色零件误报", () => {
  assert.match(
    inspectPhoto(
      pixels((x) => x % 20),
      100,
      100,
    ).join(),
    /过暗/,
  );
  assert.match(
    inspectPhoto(
      pixels((x) => 255 - (x % 20)),
      100,
      100,
    ).join(),
    /曝光/,
  );
  assert.deepEqual(
    inspectPhoto(
      pixels((x, y) => (part(x, y) ? 0 : 255)),
      100,
      100,
    ),
    [],
  );
  assert.deepEqual(
    inspectPhoto(
      pixels(() => 255),
      100,
      100,
    ),
    [],
  );
});
test("大面积软边与清晰边缘区分", () => {
  const soft = pixels((x) => 128 + 120 * Math.sin(x * 0.13));
  assert.match(inspectPhoto(soft, 100, 100).join(), /对焦/);
  assert.deepEqual(
    inspectPhoto(
      pixels((x) => (x % 30 < 15 ? 10 : 250)),
      100,
      100,
    ),
    [],
  );
});
