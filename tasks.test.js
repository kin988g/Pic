import test from "node:test";
import assert from "node:assert/strict";
import { unzipSync } from "fflate";
import {
  allocateName,
  normalizeConcurrency,
  packImages,
  runExport,
} from "./tasks.js";

function installMockDOM() {
  const prevDocument = globalThis.document;
  const prevCreate = URL.createObjectURL;
  const prevRevoke = URL.revokeObjectURL;

  const downloads = [];
  let activeModal = null;

  function makeEl(tag) {
    return {
      tagName: tag.toUpperCase(),
      textContent: "",
      hidden: false,
      value: 0,
      max: 0,
      onclick: null,
      click() {
        this.onclick?.();
      },
    };
  }

  const fakeDocument = {
    body: {
      append(el) {
        activeModal = el;
      },
    },
    createElement(tag) {
      if (tag === "dialog") {
        const buttons = Array.from({ length: 6 }, () => makeEl("button"));
        const elems = {
          h2: makeEl("h2"),
          progress: makeEl("progress"),
          p: makeEl("p"),
          div: makeEl("div"),
          pre: makeEl("pre"),
        };
        const modal = {
          className: "",
          innerHTML: "",
          open: false,
          onclose: null,
          oncancel: null,
          buttons,
          elems,
          setAttribute() {},
          querySelectorAll(sel) {
            return sel === "button" ? buttons : [];
          },
          querySelector(sel) {
            return elems[sel] || makeEl(sel);
          },
          showModal() {
            this.open = true;
          },
          close() {
            if (!this.open) return;
            this.open = false;
            this.onclose?.();
          },
          remove() {
            if (activeModal === this) activeModal = null;
          },
        };
        return modal;
      }
      if (tag === "a") {
        return {
          href: "",
          download: "",
          click() {
            downloads.push({ href: this.href, download: this.download });
          },
        };
      }
      return makeEl(tag);
    },
  };

  const blobs = new Map();
  let seq = 0;
  globalThis.document = fakeDocument;
  URL.createObjectURL = (blob) => {
    const id = `blob:mock-${++seq}`;
    blobs.set(id, blob);
    return id;
  };
  URL.revokeObjectURL = (id) => {
    blobs.delete(id);
  };

  return {
    downloads,
    blobs,
    getModal: () => activeModal,
    restore() {
      globalThis.document = prevDocument;
      URL.createObjectURL = prevCreate;
      URL.revokeObjectURL = prevRevoke;
    },
  };
}

function makeItems(names) {
  return names.map((name, i) => ({
    p: { files: names.map((n) => ({ name: n, webkitRelativePath: "" })) },
    i,
    d: {},
  }));
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("压缩包保留中文名及原始字节，自动处理大小写冲突", async () => {
  const used = new Set(),
    names = ["商品A", "商品a", "商品A"].map((base) =>
      allocateName(used, base, "image/png"),
    );
  assert.deepEqual(names, ["商品A.png", "商品a_2.png", "商品A_3.png"]);
  const zip = await packImages(
    names.map((name, i) => ({ name, blob: new Blob([new Uint8Array([i])]) })),
  );
  const files = unzipSync(new Uint8Array(await zip.arrayBuffer()));
  assert.deepEqual(Object.keys(files), names);
  names.forEach((name, i) => assert.deepEqual([...files[name]], [i]));
});

test("空批次不会打开窗口或发起下载", async () => {
  assert.deepEqual(await runExport([], () => assert.fail()), {
    count: 0,
    cancelled: false,
  });
});

test("normalizeConcurrency defaults to 2 and bounds values between 1 and 4", () => {
  assert.equal(normalizeConcurrency(undefined), 2);
  assert.equal(normalizeConcurrency(0), 2);
  assert.equal(normalizeConcurrency(-3), 2);
  assert.equal(normalizeConcurrency(NaN), 2);
  assert.equal(normalizeConcurrency(1), 1);
  assert.equal(normalizeConcurrency(2), 2);
  assert.equal(normalizeConcurrency(3.8), 3);
  assert.equal(normalizeConcurrency(10), 4);
});

test("并发导出按 concurrency=2 并行提速，全部产出无遗漏且保持确定性顺序", async () => {
  const env = installMockDOM();
  try {
    const items = makeItems([
      "01.jpg",
      "02.jpg",
      "03.jpg",
      "04.jpg",
      "05.jpg",
      "06.jpg",
    ]);
    let inFlight = 0;
    let maxInFlight = 0;

    // Deliberately make even indices slower than odd indices to verify
    // deterministic naming & ZIP ordering despite out-of-order completion.
    const result = await runExport(
      items,
      async (item) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await delay(item.i % 2 === 0 ? 35 : 8);
          return {
            base: "SKU",
            blob: new Blob([new Uint8Array([item.i])], { type: "image/png" }),
            warnings: [],
          };
        } finally {
          inFlight--;
        }
      },
      { concurrency: 2 },
    );

    assert.deepEqual(result, { count: 6, cancelled: false });
    assert.equal(maxInFlight, 2, "should run 2 workers concurrently");
    assert.equal(env.downloads.length, 1);

    const zipBlob = env.blobs.get(env.downloads[0].href);
    const files = unzipSync(new Uint8Array(await zipBlob.arrayBuffer()));
    const expectedNames = [
      "SKU.png",
      "SKU_2.png",
      "SKU_3.png",
      "SKU_4.png",
      "SKU_5.png",
      "SKU_6.png",
    ];
    assert.deepEqual(Object.keys(files), expectedNames);
    expectedNames.forEach((name, idx) =>
      assert.deepEqual([...files[name]], [idx]),
    );
  } finally {
    env.restore();
  }
});

test("兼容旧的 2 参数调用 runExport(items, worker) 默认并发导出", async () => {
  const env = installMockDOM();
  try {
    const items = makeItems(["a.jpg", "b.jpg", "c.jpg", "d.jpg"]);
    let inFlight = 0;
    let maxInFlight = 0;
    const result = await runExport(items, async (item) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await delay(15);
        return {
          base: `item_${item.i}`,
          blob: new Blob([new Uint8Array([item.i + 1])], { type: "image/png" }),
          warnings: [],
        };
      } finally {
        inFlight--;
      }
    });
    assert.deepEqual(result, { count: 4, cancelled: false });
    assert.equal(maxInFlight, 2);
  } finally {
    env.restore();
  }
});

test("并发导出中途取消后等待进行中任务结束，绝不启动剩余任务", async () => {
  const env = installMockDOM();
  try {
    const items = makeItems([
      "01.jpg",
      "02.jpg",
      "03.jpg",
      "04.jpg",
      "05.jpg",
      "06.jpg",
    ]);
    const started = [];
    const gates = [];

    const exportPromise = runExport(
      items,
      async (item) => {
        started.push(item.i);
        await new Promise((resolve) => gates.push(resolve));
        return {
          base: `p_${item.i}`,
          blob: new Blob([new Uint8Array([item.i])], { type: "image/png" }),
          warnings: [],
        };
      },
      { concurrency: 2 },
    );

    // Wait until both concurrent workers have started items 0 and 1
    while (gates.length < 2) await delay(2);
    assert.deepEqual(started, [0, 1]);

    const modal = env.getModal();
    const [, cancelBtn, , , , closeBtn] = modal.buttons;
    cancelBtn.click();

    // Release the two in-flight workers
    while (gates.length) gates.shift()();

    // Wait until export settles into cancelled state (close button becomes visible)
    while (closeBtn.hidden) await delay(2);
    assert.deepEqual(started, [0, 1], "cancelled export must not start remaining tasks");
    assert.equal(env.downloads.length, 0, "cancelled export must not auto-download ZIP");

    closeBtn.click();
    const result = await exportPromise;
    assert.deepEqual(result, { count: 2, cancelled: true });
  } finally {
    env.restore();
  }
});

test("并发导出支持暂停并在恢复后唤醒全部 worker 完成剩余任务", async () => {
  const env = installMockDOM();
  try {
    const items = makeItems(["01.jpg", "02.jpg", "03.jpg", "04.jpg"]);
    const started = [];
    const gates = [];

    const exportPromise = runExport(
      items,
      async (item) => {
        started.push(item.i);
        if (item.i < 2) {
          await new Promise((resolve) => gates.push(resolve));
        } else {
          await delay(5);
        }
        return {
          base: `p_${item.i}`,
          blob: new Blob([new Uint8Array([item.i])], { type: "image/png" }),
          warnings: [],
        };
      },
      { concurrency: 2 },
    );

    while (gates.length < 2) await delay(2);
    const modal = env.getModal();
    const [pauseBtn] = modal.buttons;
    // Pause while items 0 & 1 are in-flight
    pauseBtn.click();
    while (gates.length) gates.shift()();
    await delay(20);

    // Neither worker should have started item 2 or 3 while paused
    assert.deepEqual(started, [0, 1]);

    // Resume and verify all workers wake up and complete items 2 & 3
    pauseBtn.click();
    const result = await exportPromise;
    assert.deepEqual(result, { count: 4, cancelled: false });
    assert.deepEqual(started.sort(), [0, 1, 2, 3]);
    assert.equal(env.downloads.length, 1);
  } finally {
    env.restore();
  }
});
