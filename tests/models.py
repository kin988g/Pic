"""Compare pinned model weights through the same application worker."""
import hashlib
import os
import shutil
import sys
from pathlib import Path
from urllib.parse import urlparse

from PIL import Image, ImageChops, ImageDraw
from playwright.sync_api import sync_playwright

from photos import BLOCKS, count, mask, sample

SMALL = "309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8"
FULL = "8d10d2f3bb75ae3b6d527c77944fc5e7dcd94b29809d47a739a7a728a912b491"


def benchmark(weights):
    photo = sample("blox.jpg")
    reference = Image.new("1", photo.size, 0)
    for polygon in BLOCKS:
        ImageDraw.Draw(reference).polygon(polygon, fill=255)
    url = os.environ.get("PIC_URL", "http://localhost:5173").rstrip("/")
    if urlparse(url).hostname not in {"localhost", "127.0.0.1"}:
        raise ValueError("Use a local Vite server")

    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=shutil.which("chromium"))
        page = browser.new_page()
        page.goto(url)
        page.evaluate("""() => {
          const input=document.createElement('input');
          input.type='file';input.id='testModel';document.body.append(input)
        }""")
        for name, path, expected in [
            ("U2NetP", Path(__file__).resolve().parents[1] / "u2netp.onnx", SMALL),
            ("U2Net", weights, FULL),
        ]:
            if hashlib.sha256(path.read_bytes()).hexdigest() != expected:
                raise ValueError(f"Unexpected weights for {name}")
            full = expected == FULL
            if full:
                page.set_input_files("#testModel", path)
                page.eval_on_selector("#testModel", """async input => {
                    const {addWeights} = await import('/cutout.js')
                    await addWeights(input.files[0])
                }""")
            for kit in (False, True):
                result = mask(page, photo, kit, model="u2net" if full else "lite")
                overlap = count(ImageChops.logical_and(result, reference))
                union = count(ImageChops.logical_or(result, reference))
                iou, recall = overlap/union, overlap/count(reference)
                print(f"{name} kit={kit} IoU={iou:.4f} recall={recall:.4f}", flush=True)
                if full and kit:
                    assert iou >= 0.86 and recall >= 0.89
        browser.close()


if __name__ == "__main__":
    benchmark(Path(sys.argv[1]))
