// Optional local RTX 3090 / CUDA GPU Sidecar bridge protocol
// (accelerates BEN2 FP16, BiRefNet FP16, IS-Net, MI-GAN, Real-ESRGAN 4x->2x,
// and optional IC-Light relighting over loopback HTTP).
// Strict URL allowlist (localhost / 127.0.0.1 / HTTPS) + automatic graceful
// fallback to built-in browser WebGPU/WASM engines whenever sidecar is offline.

const ALLOWED_TASKS = new Set(["relight", "inpaint", "upscale", "cutout"]);
const STORAGE_KEY = "pic-studio.gpu-bridge.v1";

export const DEFAULT_BRIDGE_CONFIG = Object.freeze({
  enabled: false,
  endpoint: "http://127.0.0.1:7865",
  token: "",
  timeoutMs: 45_000,
});

let runtimeConfig = loadStoredBridgeConfig();
let runtimeStatus = null; // { ok, device, provider, capabilities, models, latencyMs }

function loadStoredBridgeConfig() {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_BRIDGE_CONFIG };
    return normalizeBridgeConfig(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_BRIDGE_CONFIG };
  }
}

export function getBridgeConfig() {
  return { ...runtimeConfig };
}

export function setBridgeConfig(next) {
  runtimeConfig = normalizeBridgeConfig({ ...runtimeConfig, ...(next || {}) });
  if (!runtimeConfig.enabled) runtimeStatus = null;
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(runtimeConfig));
  } catch {
    // Ignore private-mode storage restrictions.
  }
  return getBridgeConfig();
}

export function getBridgeStatus() {
  return runtimeStatus ? { ...runtimeStatus } : null;
}

export function hasBridgeCapability(task, modelName = null) {
  if (!runtimeConfig.enabled || !runtimeStatus?.ok) return false;
  if (!runtimeStatus.capabilities?.includes(task)) return false;
  if (task === "cutout" && modelName) {
    const list = runtimeStatus.models?.cutout;
    if (Array.isArray(list) && list.length > 0) {
      return list.includes(modelName);
    }
  }
  return true;
}

export function bytesToBase64(bytes) {
  const u8 =
    bytes instanceof Uint8Array
      ? bytes
      : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (typeof Buffer === "function") {
    return Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString("base64");
  }
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < u8.length; i += chunk) {
    binary += String.fromCharCode(...u8.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function validateBridgeUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return { ok: false, reason: "服务端点为空" };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: "无效的 URL 格式" };
  }
  const proto = parsed.protocol;
  const host = parsed.hostname.toLowerCase();
  const isLoopback =
    host === "127.0.0.1" || host === "localhost" || host === "[::1]";

  if (proto === "https:") {
    return { ok: true, origin: parsed.origin, url: parsed.href.replace(/\/+$/, "") };
  }
  if (proto === "http:" && isLoopback) {
    return { ok: true, origin: parsed.origin, url: parsed.href.replace(/\/+$/, "") };
  }
  return {
    ok: false,
    reason: "出于安全限制，仅允许本机回环地址 (http://127.0.0.1 / localhost) 或 HTTPS 端点",
  };
}

export function normalizeBridgeConfig(value) {
  const v = value && typeof value === "object" ? value : {};
  const enabled = v.enabled === true;
  const endpoint =
    typeof v.endpoint === "string" && v.endpoint.trim()
      ? v.endpoint.trim().replace(/\/+$/, "")
      : DEFAULT_BRIDGE_CONFIG.endpoint;
  const token = typeof v.token === "string" ? v.token.trim().slice(0, 256) : "";
  const rawTimeout = Number(v.timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.max(2000, Math.min(180_000, Math.round(rawTimeout)))
    : DEFAULT_BRIDGE_CONFIG.timeoutMs;
  return { enabled, endpoint, token, timeoutMs };
}

function buildHeaders(token, extra = {}) {
  const headers = { ...extra };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

export async function probeBridgeHealth(
  config = runtimeConfig,
  fetchImpl = globalThis.fetch,
) {
  const cfg = normalizeBridgeConfig(config);
  const check = validateBridgeUrl(cfg.endpoint);
  if (!check.ok) {
    return { ok: false, reason: check.reason, capabilities: [], latencyMs: 0 };
  }
  if (typeof fetchImpl !== "function") {
    return { ok: false, reason: "当前环境不支持网络请求", capabilities: [], latencyMs: 0 };
  }
  const start = Date.now();
  try {
    const res = await fetchImpl(`${check.url}/health`, {
      method: "GET",
      headers: buildHeaders(cfg.token),
      signal: AbortSignal.timeout(Math.min(cfg.timeoutMs, 5000)),
    });
    const latencyMs = Date.now() - start;
    if (!res?.ok) {
      return {
        ok: false,
        reason: `HTTP ${res?.status || 0}`,
        capabilities: [],
        latencyMs,
      };
    }
    const body = await res.json();
    const capabilities = Array.isArray(body?.capabilities)
      ? body.capabilities.filter((c) => ALLOWED_TASKS.has(c))
      : [];
    return {
      ok: true,
      version: String(body?.version || "1.0"),
      device: String(body?.device || "gpu"),
      provider: String(body?.provider || ""),
      vramMB: Number(body?.vramMB || 0),
      models: body?.models && typeof body.models === "object" ? body.models : {},
      engines: body?.engines && typeof body.engines === "object" ? body.engines : {},
      capabilities,
      latencyMs,
    };
  } catch (err) {
    return {
      ok: false,
      reason: err?.message || "连接超时",
      capabilities: [],
      latencyMs: Date.now() - start,
    };
  }
}

export async function refreshBridgeStatus(fetchImpl = globalThis.fetch) {
  const status = await probeBridgeHealth(runtimeConfig, fetchImpl);
  runtimeStatus = status;
  return status;
}

/**
 * Invoke a high-tier sidecar GPU task (`/v1/{task}`).
 * Returns `{ rgba: Uint8ClampedArray, width, height, provider, elapsedMs }`
 * on success, or `null` (signaling callers to fall back seamlessly to local
 * browser engines).
 */
export async function invokeBridgeTask(
  task,
  payload,
  config = runtimeConfig,
  fetchImpl = globalThis.fetch,
) {
  if (!ALLOWED_TASKS.has(task)) {
    throw new Error("不支持的 AI 桥接任务类型：" + task);
  }
  const cfg = normalizeBridgeConfig(config);
  if (!cfg.enabled) return null;

  const check = validateBridgeUrl(cfg.endpoint);
  if (!check.ok || typeof fetchImpl !== "function") return null;

  try {
    const res = await fetchImpl(`${check.url}/v1/${task}`, {
      method: "POST",
      headers: buildHeaders(cfg.token, { "Content-Type": "application/json" }),
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    if (!res?.ok) return null;
    const width = Number(res.headers?.get?.("x-image-width") || payload?.width || 0);
    const height = Number(res.headers?.get?.("x-image-height") || payload?.height || 0);
    const provider = res.headers?.get?.("x-provider") || "";
    const model = res.headers?.get?.("x-model") || "";
    const elapsedMs = Number(
      res.headers?.get?.("x-time-ms") || res.headers?.get?.("x-elapsed-ms") || 0,
    );
    const buf = await res.arrayBuffer();
    if (!(width > 0 && height > 0) || buf.byteLength !== width * height * 4) {
      return null;
    }
    return {
      rgba: new Uint8ClampedArray(buf),
      width,
      height,
      provider,
      model,
      elapsedMs,
    };
  } catch {
    return null;
  }
}
