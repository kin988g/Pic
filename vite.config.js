import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "vite";

const SAFE_ONNX_NAME = /^[a-zA-Z0-9._-]+\.onnx$/i;
const DEEPSEEK_API_URL =
  process.env.DEEPSEEK_API_URL || "https://api.deepseek.com/chat/completions";
const DEEPSEEK_MODEL = process.env.DEEPSEEK_VISION_MODEL || "deepseek-flash";
const MAX_ANALYZE_BODY_BYTES = 10 * 1024 * 1024;

const PLANNER_SYSTEM_PROMPT = `你是专业电商商品图修图策划师。你会收到一张商品照片和可选的商品参数，请严格分析照片内容，输出纯 JSON（不要 markdown 代码块、不要多余解释），为自动化修图管线制定单图最优处理方案。

输出 JSON 必须严格遵守以下结构：
{
  "summary": "35字以内中文总结：指出图像主要问题与建议动作",
  "mode": "ai | kit | keep",
  "cleanupRegions": [
    {
      "x": 0.0,
      "y": 0.0,
      "w": 0.25,
      "h": 0.1,
      "fill": "bg | inpaint",
      "label": "简短中文说明"
    }
  ],
  "crop": { "top": 0, "bottom": 0, "left": 0, "right": 0 },
  "deskew": { "enabled": false, "snap": "auto | horizontal | vertical" },
  "defringe": { "strength": 0.35, "halo": 0 },
  "upscale": { "mode": "auto | on | off", "denoise": 20 },
  "relight": {
    "preset": "off | studio-soft | dark-rim | metallic | sculpt",
    "strength": 0,
    "angle": -45,
    "rim": 0,
    "wrap": 0
  },
  "shadow": {
    "enabled": true,
    "mode": "flat | ground",
    "opacity": 26,
    "softness": 50,
    "offset": 12,
    "elevation": 18
  },
  "enhance": {
    "auto": false,
    "exposure": 0,
    "temperature": 0,
    "tint": 0,
    "contrast": 0,
    "shadows": 0,
    "clarity": 0,
    "sharpen": 0
  }
}

决策原则：
1. mode：单件商品或紧耦合主体用 "ai"；多个分离散件/套装（如散落弹簧、多颗螺丝、零件组合）必须用 "kit"；若照片本身已是干净成品且不需要换底，用 "keep"。
2. cleanupRegions：只框选确实存在的促销横幅、卖点文案、店铺水印、角标、UI 按钮、二维码；如果原图干净无任何文字/水印/促销条，必须输出空数组 []！
   - 坐标 [x, y, w, h] 为相对整图宽高的 [0, 1] 浮点数，务必贴合文字/水印外框，**绝对禁止**框住或擦边切到商品主体的任何部分（哪怕 1% 边缘也不能用 fill="bg" 切到商品）！
   - 若文字/水印完全位于空白背景上且与商品有明显间距，fill 设为 "bg"；
   - 若文字/水印贴近或压在商品主体上，必须用紧贴文字的最小框并设 fill="inpaint"（绝不用 "bg" 切坏商品）。
3. crop：仅当图片四周边缘存在整条白边/黑边/底部满宽度促销红条且完全不含商品主体时，才填对应边裁切比例（0~0.35）；否则必须全为 0，切勿裁到边缘配件。
4. deskew：仅当单个长条形或规则主体明显歪斜（3°~25°）时 enabled=true（横向长条用 "horizontal"，竖立件用 "vertical"，否则 "auto"）；散装多件套装或本身已端正的图设 enabled=false。
5. defringe：strength 0~1（浅色底上的深色/金属/精细件易出白边，设 0.4~0.65）；halo 0~0.55（仅当目标背景色较深如深灰/深黑时给暗色主体补 0.25~0.45 轮廓背光，浅底设 0）。
6. upscale：仅当原图分辨率明显偏低（如 <800px）或极糊才设 mode="on"；普通清晰图或浅景深虚化图设 "auto" 或 "off"（避免放大虚化白边）；噪点多/压缩痕迹重的图 denoise 设 25~45，干净图设 10~20。
7. relight：光线已经干净均匀、或属于散装细小金属件/弹簧/多零件套装（kit 模式）时，优先 preset="off" 保持真实细节；单件大主体光线平淡才用 "metallic" / "dark-rim" / "studio-soft"，并合理设置 strength(25~45)、angle(-60~-30)、rim(金属/深底 35~55，柔光 15~25)、wrap(15~28)。
8. shadow：平铺/俯拍散件用 mode="flat"，立式/立体摆拍商品用 mode="ground"；opacity 18~36，softness 40~65，offset 与 relight.angle 反向一致（如左上打光则阴影偏右 +10~+20）。
9. enhance：室内发黄偏暖可设 temperature -8~-20 校正白平衡；画面偏暗可设 auto=true 或 shadows 10~25；金属/精密件可适当 clarity 10~25、sharpen 15~30；避免过曝或过锐。`;

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf-8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, obj) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(obj));
}

function deepseekMiddleware() {
  return async (req, res, next) => {
    const rawUrl = req.url || "";
    const pathname = rawUrl.split("?")[0];
    if (!pathname.startsWith("/__deepseek/")) return next();

    const apiKey = (process.env.DEEPSEEK_API_KEY || "").trim();
    const route = pathname.slice("/__deepseek/".length);

    if (route === "status" && req.method === "GET") {
      sendJson(res, 200, {
        available: Boolean(apiKey),
        model: DEEPSEEK_MODEL,
      });
      return;
    }

    if (route === "analyze" && req.method === "POST") {
      if (!apiKey) {
        sendJson(res, 503, {
          ok: false,
          error: "未检测到环境变量 DEEPSEEK_API_KEY",
        });
        return;
      }

      let body;
      try {
        body = await readJsonBody(req, MAX_ANALYZE_BODY_BYTES);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
        return;
      }

      const imageDataUrl =
        typeof body.imageDataUrl === "string" ? body.imageDataUrl.trim() : "";
      if (
        !/^data:image\/(jpeg|jpg|png|webp|gif);base64,[a-zA-Z0-9+/=]+$/i.test(
          imageDataUrl,
        )
      ) {
        sendJson(res, 400, { ok: false, error: "无效的图片数据格式" });
        return;
      }

      const meta = body.meta && typeof body.meta === "object" ? body.meta : {};
      const userParts = [
        "请分析这张商品图并按要求输出严格 JSON 处理方案。",
      ];
      if (meta.fileName) userParts.push(`文件名：${String(meta.fileName).slice(0, 120)}`);
      if (meta.width && meta.height) {
        userParts.push(`原图尺寸：${meta.width} × ${meta.height} px`);
      }
      if (meta.targetSize) {
        userParts.push(`目标输出画布：${meta.targetSize} × ${meta.targetSize} px`);
      }
      if (meta.sku) userParts.push(`SKU：${String(meta.sku).slice(0, 80)}`);
      if (meta.title) userParts.push(`商品名称：${String(meta.title).slice(0, 120)}`);
      if (meta.bg) {
        userParts.push(`当前画布目标背景色：${String(meta.bg).slice(0, 24)}（${String(meta.bgStyle || "solid").slice(0, 24)}）`);
      }

      const t0 = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 50000);
      try {
        const upstream = await fetch(DEEPSEEK_API_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: DEEPSEEK_MODEL,
            thinking: { type: "disabled" },
            response_format: { type: "json_object" },
            max_tokens: 1400,
            messages: [
              { role: "system", content: PLANNER_SYSTEM_PROMPT },
              {
                role: "user",
                content: [
                  { type: "text", text: userParts.join("\n") },
                  {
                    type: "image_url",
                    image_url: { url: imageDataUrl, detail: "high" },
                  },
                ],
              },
            ],
          }),
          signal: controller.signal,
        });

        const text = await upstream.text();
        if (!upstream.ok) {
          let detail = text.slice(0, 240);
          try {
            const parsedErr = JSON.parse(text);
            detail = parsedErr?.error?.message || detail;
          } catch {
            // keep raw excerpt
          }
          sendJson(res, upstream.status >= 400 ? upstream.status : 502, {
            ok: false,
            error: `DeepSeek API 请求失败 (${upstream.status}): ${detail}`,
          });
          return;
        }

        const payload = JSON.parse(text);
        const content = payload?.choices?.[0]?.message?.content;
        if (typeof content !== "string" || !content.trim()) {
          sendJson(res, 502, {
            ok: false,
            error: "DeepSeek 返回内容为空",
          });
          return;
        }

        let plan;
        try {
          plan = JSON.parse(content);
        } catch {
          const match = content.match(/\{[\s\S]*\}/);
          if (!match) {
            sendJson(res, 502, {
              ok: false,
              error: "DeepSeek 返回的方案不是有效 JSON",
            });
            return;
          }
          plan = JSON.parse(match[0]);
        }

        sendJson(res, 200, {
          ok: true,
          model: payload.model || DEEPSEEK_MODEL,
          latencyMs: Date.now() - t0,
          usage: payload.usage || null,
          plan,
        });
      } catch (err) {
        const msg =
          err?.name === "AbortError"
            ? "DeepSeek 分析超时，请稍后重试"
            : err?.message || "DeepSeek 连接失败";
        sendJson(res, 502, { ok: false, error: msg });
      } finally {
        clearTimeout(timer);
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: "Not found" });
  };
}

function localModelsMiddleware() {
  const modelsDir = path.resolve(process.cwd(), "models");

  return (req, res, next) => {
    const rawUrl = req.url || "";
    const pathname = rawUrl.split("?")[0];
    if (!pathname.startsWith("/__local-models/")) return next();

    const rel = pathname.slice("/__local-models/".length);
    if (rel === "manifest.json") {
      let entries = [];
      if (fs.existsSync(modelsDir)) {
        entries = fs
          .readdirSync(modelsDir)
          .filter((name) => SAFE_ONNX_NAME.test(name))
          .map((file) => {
            const stat = fs.statSync(path.join(modelsDir, file));
            return {
              file,
              bytes: stat.size,
              url: `/__local-models/${encodeURIComponent(file)}`,
            };
          })
          .filter((e) => e.bytes > 0)
          .sort((a, b) => a.file.localeCompare(b.file));
      }
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify({ models: entries }));
      return;
    }

    let decoded = "";
    try {
      decoded = decodeURIComponent(rel);
    } catch {
      res.statusCode = 400;
      res.end("Bad request");
      return;
    }

    if (!SAFE_ONNX_NAME.test(decoded) || decoded !== path.basename(decoded)) {
      res.statusCode = 403;
      res.end("Forbidden");
      return;
    }

    const full = path.resolve(modelsDir, decoded);
    if (!full.startsWith(modelsDir + path.sep) || !fs.existsSync(full)) {
      res.statusCode = 404;
      res.end("Not found");
      return;
    }

    const stat = fs.statSync(full);
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Length", String(stat.size));
    res.setHeader("Cache-Control", "no-store");
    fs.createReadStream(full).pipe(res);
  };
}

export default defineConfig({
  plugins: [
    {
      name: "pic-local-models",
      configureServer(server) {
        server.middlewares.use(localModelsMiddleware());
        server.middlewares.use(deepseekMiddleware());
      },
      configurePreviewServer(server) {
        server.middlewares.use(localModelsMiddleware());
        server.middlewares.use(deepseekMiddleware());
      },
    },
  ],
});
