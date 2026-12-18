import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_BRIDGE_CONFIG,
  bytesToBase64,
  getBridgeConfig,
  hasBridgeCapability,
  invokeBridgeTask,
  normalizeBridgeConfig,
  probeBridgeHealth,
  refreshBridgeStatus,
  setBridgeConfig,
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

test("probeBridgeHealth, runtime status, bytesToBase64, and invokeBridgeTask work with graceful offline fallback", async () => {
  assert.equal(bytesToBase64(new Uint8Array([1, 2, 3, 255])), "AQID/w==");

  setBridgeConfig({ enabled: true, endpoint: "http://127.0.0.1:7865" });
  const health = await refreshBridgeStatus(async (url) => {
    assert.equal(url, "http://127.0.0.1:7865/health");
    return {
      ok: true,
      json: async () => ({
        version: "2.0.0",
        device: "NVIDIA GeForce RTX 3090 (24GB CUDA)",
        provider: "CUDAExecutionProvider",
        vramMB: 24576,
        capabilities: ["cutout", "relight", "inpaint", "unknown-cap"],
        models: { cutout: ["ben2", "birefnet", "isnet"] },
      }),
    };
  });
  assert.equal(health.ok, true);
  assert.equal(health.vramMB, 24576);
  assert.deepEqual(health.capabilities, ["cutout", "relight", "inpaint"]);
  assert.equal(hasBridgeCapability("cutout", "ben2"), true);
  assert.equal(hasBridgeCapability("cutout", "rmbg"), false);
  assert.equal(hasBridgeCapability("inpaint"), true);
  assert.equal(hasBridgeCapability("upscale"), false);
  assert.equal(getBridgeConfig().enabled, true);

  // Clean up runtime state so other tests stay isolated
  setBridgeConfig({ enabled: false });
  assert.equal(hasBridgeCapability("cutout", "ben2"), false);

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
        headers: new Headers({
          "x-image-width": "2",
          "x-image-height": "2",
          "x-provider": "CUDAExecutionProvider",
          "x-elapsed-ms": "120",
        }),
        arrayBuffer: async () => outRgba.buffer,
      };
    },
  );
  assert.equal(okRes.width, 2);
  assert.equal(okRes.height, 2);
  assert.equal(okRes.provider, "CUDAExecutionProvider");
  assert.equal(okRes.elapsedMs, 120);
  assert.equal(okRes.rgba[0], 180);
});
