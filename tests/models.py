"""Compare the same Vite worker on pinned weights without modifying the app."""
import hashlib
import os
import shutil
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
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

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path != "/weights":
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Access-Control-Allow-Origin", url)
            self.end_headers()
            self.wfile.write(data)
            self.server.sent = True

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server, sync_playwright() as pw:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        browser = pw.chromium.launch(executable_path=shutil.which("chromium"))
        for name, path, expected in [
            ("U2NetP", Path(__file__).resolve().parents[1] / "u2netp.onnx", SMALL),
            ("U2Net", weights, FULL),
        ]:
            data = path.read_bytes()
            if hashlib.sha256(data).hexdigest() != expected:
                raise ValueError(f"Unexpected weights for {name}")
            server.sent = False
            page = browser.new_page()
            # Intercept the worker's Vite URL module, never writing into public/.
            page.route("**/u2netp.onnx?*", lambda route: route.fulfill(
                content_type="application/javascript",
                body=f'export default "http://127.0.0.1:{server.server_port}/weights";',
            ))
            page.goto(url)
            for kit in (False, True):
                result = mask(page, photo, kit)
                assert server.sent, "Model import was not intercepted"
                overlap = count(ImageChops.logical_and(result, reference))
                union = count(ImageChops.logical_or(result, reference))
                print(f"{name} kit={kit} IoU={overlap/union:.4f} "
                      f"recall={overlap/count(reference):.4f}")
            page.close()
        browser.close()
        server.shutdown()


if __name__ == "__main__":
    benchmark(Path(sys.argv[1]))
