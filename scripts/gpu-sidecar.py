#!/usr/bin/env python3
"""
Pic Local GPU Sidecar Server (Reference Implementation for P2 ai-bridge.js)

Exposes a local loopback-only HTTP server on http://127.0.0.1:7865:
  GET  /health       -> JSON capability manifest (version, device, capabilities)
  POST /v1/relight   -> Studio relighting endpoint (pluggable IC-Light / PyTorch hook)
  POST /v1/inpaint   -> High-res generative inpainting endpoint (pluggable FLUX-Fill / LaMa hook)
  POST /v1/upscale   -> High-tier super-resolution endpoint (pluggable SUPIR / Real-ESRGAN hook)

Usage:
  python scripts/gpu-sidecar.py --host 127.0.0.1 --port 7865
"""

import argparse
import base64
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

VERSION = "1.0.0"


def detect_device():
    try:
        import torch  # type: ignore

        if torch.cuda.is_available():
            return f"cuda:{torch.cuda.get_device_name(0)}"
        if getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
            return "mps"
    except Exception:
        pass
    return "cpu-passthrough"


def make_handler(token: str, device: str):
    class SidecarHandler(BaseHTTPRequestHandler):
        def _cors(self):
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
            self.send_header(
                "Access-Control-Expose-Headers", "x-image-width, x-image-height"
            )

        def _authorized(self):
            if not token:
                return True
            return self.headers.get("Authorization") == f"Bearer {token}"

        def do_OPTIONS(self):
            self.send_response(204)
            self._cors()
            self.end_headers()

        def do_GET(self):
            if self.path.split("?")[0] != "/health":
                self.send_response(404)
                self._cors()
                self.end_headers()
                return
            if not self._authorized():
                self.send_response(401)
                self._cors()
                self.end_headers()
                return
            payload = json.dumps(
                {
                    "ok": True,
                    "version": VERSION,
                    "device": device,
                    "capabilities": ["relight", "inpaint", "upscale"],
                }
            ).encode("utf-8")
            self.send_response(200)
            self._cors()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def do_POST(self):
            if not self._authorized():
                self.send_response(401)
                self._cors()
                self.end_headers()
                return
            task = self.path.split("?")[0].removeprefix("/v1/")
            if task not in ("relight", "inpaint", "upscale"):
                self.send_response(404)
                self._cors()
                self.end_headers()
                return
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length)
            data = json.loads(raw.decode("utf-8"))
            width = int(data.get("width", 0))
            height = int(data.get("height", 0))
            rgba_b64 = data.get("rgbaBase64", "")
            rgba = base64.b64decode(rgba_b64) if rgba_b64 else b""
            if width <= 0 or height <= 0 or len(rgba) != width * height * 4:
                self.send_response(400)
                self._cors()
                self.end_headers()
                return

            # Extension point: replace passthrough with IC-Light / FLUX-Fill / Real-ESRGAN pipeline
            out = rgba
            self.send_response(200)
            self._cors()
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("x-image-width", str(width))
            self.send_header("x-image-height", str(height))
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)

        def log_message(self, fmt, *args):
            print(f"[gpu-sidecar] {self.address_string()} - {fmt % args}")

    return SidecarHandler


def main():
    parser = argparse.ArgumentParser(description="Pic Local GPU Sidecar Server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=7865)
    parser.add_argument("--token", default="")
    args = parser.parse_args()
    device = detect_device()
    server = ThreadingHTTPServer((args.host, args.port), make_handler(args.token, device))
    print(
        f"[gpu-sidecar] Listening on http://{args.host}:{args.port} (device={device})",
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        server.server_close()


if __name__ == "__main__":
    main()
