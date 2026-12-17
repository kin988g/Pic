import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createOcrPool,
  dictionaryRows,
  drawOCR,
  normalizeOCR,
  recognize,
} from "./ocr.js";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("OCR regions are opt-in and validated, expand a template at proportional coordinates", () => {
  const row = { x: 0.1, y: 0.2, w: 0.5, h: 0.1, text: "{SKU}", auto: false };
  const rows = normalizeOCR([
    null,
    row,
    { ...row, x: 0.9 },
    { ...row, enabled: true },
  ]);
  assert.equal(rows.length, 2);
  const calls = [];
  const ctx = {
    save() {},
    restore() {},
    fillRect(...v) {
      calls.push(v);
    },
    fillText(...v) {
      calls.push(v);
    },
  };
  drawOCR(ctx, 1000, rows, (x) => x.replace("{SKU}", "T02"));
  assert.deepEqual(calls, [
    [90, 190, 520, 120],
    ["T02", 350, 250, 520],
  ]);
});

test("词典只匹配整行，保护型号和单位", () => {
  const rows = ["1/18", "MODEL", "18 mm"].map((label) => ({
    label,
    x: 0,
    y: 0,
    w: 1,
    h: 1,
  }));
  const result = dictionaryRows(rows, [
    ["18", ""],
    ["model", "{SKU}"],
  ]);
  assert.equal(result.length, 1);
  assert.equal(result[0].text, "{SKU}");
});

test("createOcrPool 懒加载并在多次调用间只初始化 1 次 worker，支持手动释放", async () => {
  let created = 0;
  let terminated = 0;
  const pool = createOcrPool(async () => {
    const id = ++created;
    return {
      id,
      async terminate() {
        terminated++;
      },
    };
  }, 5000);

  assert.equal(created, 0, "worker should be lazily created");
  const r1 = await pool.run((w) => `a-${w.id}`);
  const r2 = await pool.run((w) => `b-${w.id}`);
  const r3 = await pool.run((w) => `c-${w.id}`);
  assert.deepEqual([r1, r2, r3], ["a-1", "b-1", "c-1"]);
  assert.equal(created, 1);
  assert.equal(terminated, 0);

  await pool.release();
  assert.equal(terminated, 1);

  const r4 = await pool.run((w) => `d-${w.id}`);
  assert.equal(r4, "d-2");
  assert.equal(created, 2);
  await pool.release();
  assert.equal(terminated, 2);
});

test("createOcrPool 并发调用严格串行执行，无竞态且只创建 1 个 worker", async () => {
  let created = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const order = [];

  const pool = createOcrPool(async () => {
    await delay(10);
    return {
      id: ++created,
      async work(label, ms) {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        order.push(`start:${label}`);
        await delay(ms);
        order.push(`end:${label}`);
        inFlight--;
        return `${label}#${this.id}`;
      },
      async terminate() {},
    };
  }, 5000);

  const results = await Promise.all([
    pool.run((w) => w.work("first", 20)),
    pool.run((w) => w.work("second", 5)),
    pool.run((w) => w.work("third", 10)),
  ]);

  assert.equal(created, 1);
  assert.equal(maxInFlight, 1, "worker tasks must run strictly serially");
  assert.deepEqual(results, ["first#1", "second#1", "third#1"]);
  assert.deepEqual(order, [
    "start:first",
    "end:first",
    "start:second",
    "end:second",
    "start:third",
    "end:third",
  ]);
  await pool.release();
});

test("createOcrPool 在 worker 抛错后自动销毁坏实例并重建恢复，队列不死锁", async () => {
  let created = 0;
  const terminatedIds = [];
  const pool = createOcrPool(async () => {
    const id = ++created;
    return {
      id,
      async terminate() {
        terminatedIds.push(id);
      },
    };
  }, 5000);

  const okBefore = await pool.run((w) => w.id);
  assert.equal(okBefore, 1);

  // Enqueue a failing task and a subsequent recovery task concurrently.
  const [failed, recovered] = await Promise.allSettled([
    pool.run(async (w) => {
      await delay(5);
      throw Error(`worker ${w.id} crashed`);
    }),
    pool.run((w) => `recovered-${w.id}`),
  ]);

  assert.equal(failed.status, "rejected");
  assert.match(failed.reason.message, /worker 1 crashed/);
  assert.deepEqual(terminatedIds, [1]);
  assert.equal(recovered.status, "fulfilled");
  assert.equal(recovered.value, "recovered-2");
  assert.equal(created, 2);

  await pool.release();
  assert.deepEqual(terminatedIds, [1, 2]);
});

test("createOcrPool 空闲超过 idleMs 自动 terminate 释放内存并在下次调用重建", async () => {
  let created = 0;
  let terminated = 0;
  const pool = createOcrPool(async () => {
    const id = ++created;
    return {
      id,
      async terminate() {
        terminated++;
      },
    };
  }, 35);

  assert.equal(await pool.run((w) => w.id), 1);
  // Active call before timeout resets the idle timer and reuses worker #1.
  await delay(15);
  assert.equal(await pool.run((w) => w.id), 1);
  assert.equal(terminated, 0);

  // Wait beyond idleMs for automatic termination.
  await delay(60);
  assert.equal(terminated, 1);

  // Next call lazily creates a fresh worker #2.
  assert.equal(await pool.run((w) => w.id), 2);
  assert.equal(created, 2);
  await pool.release();
  assert.equal(terminated, 2);
});

test("recognize 传入 shared worker 时直接使用且不销毁调用方实例", async () => {
  let terminated = false;
  const shared = {
    async recognize() {
      return {
        data: {
          blocks: [
            {
              paragraphs: [
                {
                  lines: [
                    {
                      text: "  SKU-01  ",
                      bbox: { x0: 10, y0: 20, x1: 60, y1: 40 },
                    },
                  ],
                },
              ],
            },
          ],
        },
      };
    },
    async terminate() {
      terminated = true;
    },
  };
  const rows = await recognize({ width: 100, height: 100 }, shared);
  assert.equal(terminated, false);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].label, "SKU-01");
  assert.equal(rows[0].x, 0.1);
  assert.equal(rows[0].w, 0.5);
});
