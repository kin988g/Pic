// Tesseract loads languages from fixed file names. Serve worker, WASM and
// languages on the same origin, outside of Vite's asset renaming pipeline.
import { copyFileSync, mkdirSync } from "node:fs";
const target = "public/pic-ocr-assets";
mkdirSync(target, { recursive: true });
for (const path of [
  "tesseract.js/dist/worker.min.js",
  "tesseract.js/dist/worker.min.js.LICENSE.txt",
  "tesseract.js-core/tesseract-core-lstm.wasm.js",
  ...["eng", "chi_sim"].map(
    (code) =>
      "@tesseract.js-data/" +
      code +
      "/4.0.0_best_int/" +
      code +
      ".traineddata.gz",
  ),
]) {
  copyFileSync("node_modules/" + path, target + "/" + path.split("/").at(-1));
}
copyFileSync("node_modules/tesseract.js/LICENSE.md", target + "/LICENSE.md");
copyFileSync(
  "node_modules/tesseract.js-core/LICENSE",
  target + "/core-license.txt",
);
