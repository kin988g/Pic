import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_BRIDGE_CONFIG,
  invokeBridgeTask,
  normalizeBridgeConfig,
  probeBridgeHealth,
  validateBridgeUrl,
} from "./ai-bridge.js";

test("validateBridgeUrl permits localhost/127.0.0.1 and HTTPS while rejecting unsafe remote HTTP/schemes", () => {
  assert.equal(validateBridgeUrl("http://127.0.0.1:7865").ok, true);
  assert.equal(validateBridgeUrl("http://localhost:8000/api/").ok, true);
  assert.equal(validateBridgeUrl("https://gpu.example.com/pic").ok, true);

  assert.equal(validateBridgeUrl("http://192.168.1.5:7865").ok, false);
  assert.equal(validateBridgeUrl("http://evil.example.com").ok, false);
  assert.equal(validateBridgeUrl("file:///etc/passwd").ok, false);
  assert.equal(validateBridgeUrl("javascript:alert(1)").ok, false);
  assert.equal(validateBridgeUrl("").ok, false);
});

test("normalizeBridgeConfig clamps timeout and defaults to disabled", () => {
  assert.deepEqual(normalizeBridgeConfig(undefined), DEFAULT_BRIDGE_CONFIG);
  const cfg = normalizeBridgeConfig({
    enabled: true,
    endpoint: "http://127.0.0.1:9000///",
    timeoutMs: 100,
    token: "  secret  ",
  });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.endpoint, "http://127.0.0.1:9000");
  assert.equal(cfg.timeoutMs, 2000);
  assert.equal(cfg.token, "secret");
});

test("probeBridgeHealth and invokeBridgeTask return structured data and degrade gracefully when offline", async () => {
  const health = await probeBridgeHealth(
    { enabled: true, endpoint: "http://127.0.0.1:7865" },
    async (url) => {
      assert.equal(url, "http://127.0.0.1:7865/health");
      return {
        ok: true,
        json: async () => ({
          version: "2.1",
          device: "RTX 4090",
          capabilities: ["relight", "inpaint", "unknown-cap"],
        }),
      };
    },
  );
  assert.equal(health.ok, true);
  assert.equal(health.device, "RTX 4090");
  assert.deepEqual(health.capabilities, ["relight", "inpaint"]);

  // Graceful null fallback when disabled or unreachable
  assert.equal(
    await invokeBridgeTask("relight", { width: 2, height: 2 }, { enabled: false }),
    null,
  );
  assert.equal(
    await invokeBridgeTask(
      "relight",
      { width: 2, height: 2 },
      { enabled: true, endpoint: "http://127.0.0.1:7865" },
      async () => {
        throw new Error("ECONNREFUSED");
      },
    ),
    null,
  );

  // Valid RGBA binary roundtrip
  const outRgba = new Uint8ClampedArray(2 * 2 * 4).fill(180);
  const okRes = await invokeBridgeTask(
    "relight",
    { width: 2, height: 2 },
    { enabled: true, endpoint: "http://127.0.0.1:7865", token: "tk" },
    async (url, init) => {
      assert.equal(url, "http://127.0.0.1:7865/v1/relight");
      assert.equal(init.headers.Authorization, "Bearer tk");
      return {
        ok: true,
        headers: new Headers({ "x-image-width": "2", "x-image-height": "2" }),
        arrayBuffer: async () => outRgba.buffer,
      };
    },
  );
  assert.equal(okRes.width, 2);
  assert.equal(okRes.height, 2);
  assert.equal(okRes.rgba[0], 180);
});
