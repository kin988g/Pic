import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "vite";

const SAFE_ONNX_NAME = /^[a-zA-Z0-9._-]+\.onnx$/i;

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
      },
      configurePreviewServer(server) {
        server.middlewares.use(localModelsMiddleware());
      },
    },
  ],
});
