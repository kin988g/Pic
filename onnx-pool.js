// Unified ONNX model memory coordinator (LRU eviction) so multiple heavy
// WebGPU/WASM models (cutout, inpainting, super-resolution) never exceed
// browser GPU/RAM budgets simultaneously.

export function createModelManager({ maxLoaded = 1 } = {}) {
  const limit = Math.max(1, Math.floor(Number(maxLoaded) || 1));
  const registry = new Map(); // id -> { release, bytes }
  const loaded = new Map(); // id -> timestamp (insertion order = LRU)
  let chain = Promise.resolve();

  function register(id, hooks = {}) {
    if (!id || typeof id !== "string") throw new Error("Invalid model id");
    registry.set(id, {
      release: typeof hooks.release === "function" ? hooks.release : () => {},
      bytes: Number.isFinite(hooks.bytes) ? Math.max(0, hooks.bytes) : 0,
    });
  }

  function touch(id) {
    loaded.delete(id);
    loaded.set(id, Date.now());
  }

  async function evictIfNeeded(keepId) {
    while (loaded.size >= limit && !loaded.has(keepId)) {
      const oldest = loaded.keys().next().value;
      if (oldest === undefined) break;
      loaded.delete(oldest);
      const entry = registry.get(oldest);
      if (entry) {
        try {
          await entry.release();
        } catch {
          // Best-effort memory release; never block next model load.
        }
      }
    }
  }

  function acquire(id) {
    const task = chain.then(async () => {
      if (loaded.has(id)) {
        touch(id);
        return { evicted: [] };
      }
      const before = Array.from(loaded.keys());
      await evictIfNeeded(id);
      const after = new Set(loaded.keys());
      const evicted = before.filter((k) => !after.has(k));
      touch(id);
      return { evicted };
    });
    chain = task.catch(() => {});
    return task;
  }

  function release(id) {
    const task = chain.then(async () => {
      loaded.delete(id);
      const entry = registry.get(id);
      if (entry) {
        try {
          await entry.release();
        } catch {
          // Ignore release errors during explicit cleanup.
        }
      }
    });
    chain = task.catch(() => {});
    return task;
  }

  function releaseAll() {
    const task = chain.then(async () => {
      const ids = Array.from(loaded.keys());
      loaded.clear();
      for (const id of ids) {
        const entry = registry.get(id);
        if (!entry) continue;
        try {
          await entry.release();
        } catch {
          // Ignore release errors during global teardown.
        }
      }
    });
    chain = task.catch(() => {});
    return task;
  }

  function activeModels() {
    return Array.from(loaded.keys());
  }

  function isLoaded(id) {
    return loaded.has(id);
  }

  return { register, acquire, release, releaseAll, activeModels, isLoaded };
}

export const modelManager = createModelManager({ maxLoaded: 1 });
