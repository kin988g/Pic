import test from "node:test";
import assert from "node:assert/strict";
import { createModelManager } from "./onnx-pool.js";

test("createModelManager evicts least-recently-used heavy model when limit=1", async () => {
  const released = [];
  const mgr = createModelManager({ maxLoaded: 1 });
  mgr.register("cutout", { release: () => released.push("cutout") });
  mgr.register("inpaint", { release: () => released.push("inpaint") });
  mgr.register("upscale", { release: () => released.push("upscale") });

  const r1 = await mgr.acquire("cutout");
  assert.deepEqual(r1.evicted, []);
  assert.deepEqual(mgr.activeModels(), ["cutout"]);

  const r2 = await mgr.acquire("inpaint");
  assert.deepEqual(r2.evicted, ["cutout"]);
  assert.deepEqual(released, ["cutout"]);
  assert.deepEqual(mgr.activeModels(), ["inpaint"]);

  const r3 = await mgr.acquire("upscale");
  assert.deepEqual(r3.evicted, ["inpaint"]);
  assert.deepEqual(released, ["cutout", "inpaint"]);
  assert.deepEqual(mgr.activeModels(), ["upscale"]);
});

test("createModelManager preserves LRU order when maxLoaded=2 and survives release failure", async () => {
  const released = [];
  const mgr = createModelManager({ maxLoaded: 2 });
  mgr.register("a", {
    release: () => {
      released.push("a");
      throw new Error("gpu context lost");
    },
  });
  mgr.register("b", { release: () => released.push("b") });
  mgr.register("c", { release: () => released.push("c") });

  await mgr.acquire("a");
  await mgr.acquire("b");
  // Touch 'a' so 'b' becomes oldest
  await mgr.acquire("a");
  const r = await mgr.acquire("c");
  assert.deepEqual(r.evicted, ["b"]);
  assert.deepEqual(mgr.activeModels(), ["a", "c"]);

  await mgr.releaseAll();
  assert.deepEqual(mgr.activeModels(), []);
  assert.ok(released.includes("a"));
  assert.ok(released.includes("c"));
});
