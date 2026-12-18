// Optional local GPU / high-tier external AI Sidecar bridge protocol
// (supports IC-Light relighting, FLUX-Fill / LaMa-large inpainting, SUPIR/4x SR).
// Strict URL allowlist (localhost / 127.0.0.1 / HTTPS) + automatic graceful
// fallback to built-in browser engines whenever sidecar is offline.

const ALLOWED_TASKS = new Set(["relight", "inpaint", "upscale", "cutout"]);

export const DEFAULT_BRIDGE_CONFIG = Object.freeze({
  enabled: false,
  endpoint: "http://127.0.0.1:7865",
  token: "",
  timeoutMs: 30_000,
});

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
  config,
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
      signal: AbortSignal.timeout(Math.min(cfg.timeoutMs, 8000)),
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

/**
 * Invoke a high-tier sidecar GPU task (`/v1/{task}`).
 * Returns `{ rgba: Uint8ClampedArray, width, height }` on success, or `null`
 * (signaling callers to fall back seamlessly to local browser engines).
 */
export async function invokeBridgeTask(
  task,
  payload,
  config,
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
    const buf = await res.arrayBuffer();
    if (!(width > 0 && height > 0) || buf.byteLength !== width * height * 4) {
      return null;
    }
    return {
      rgba: new Uint8ClampedArray(buf),
      width,
      height,
    };
  } catch {
    return null;
  }
}
