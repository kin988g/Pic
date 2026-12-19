#!/usr/bin/env python3
"""
Pic Local RTX 3090 / CUDA GPU Sidecar Server

Runs the downloaded commercial ONNX models in `models/` directly on local NVIDIA
GPU Tensor Cores via onnxruntime-gpu (CUDAExecutionProvider), unlocking:
  - BEN2 1024px FP16 (MIT)      ~0.15-0.30s / image on RTX 3090
  - BiRefNet-lite 1024px FP16   ~0.10-0.25s / image on RTX 3090
  - IS-Net 1024px (Apache-2.0)  ~0.10-0.20s / image on RTX 3090
  - MI-GAN 512px Inpaint (MIT)  ~0.04-0.08s / ROI   on RTX 3090
  - Real-ESRGAN 4x->2x (BSD-3)  ~0.08-0.20s / image on RTX 3090

Endpoints (loopback-only by default: http://127.0.0.1:7865):
  GET  /health       -> JSON capability & GPU status manifest
  POST /v1/cutout    -> High-res GPU matting (returns RGBA with updated alpha)
  POST /v1/inpaint   -> Neural ROI inpainting (returns RGBA)
  POST /v1/upscale   -> 4x->2x super-sampling upscale (returns 2x RGBA)
  POST /v1/relight   -> Relight extension hook (passthrough / optional IC-Light)

Usage:
  .venv-gpu\\Scripts\\python.exe scripts/gpu-sidecar.py --port 7865
"""

import argparse
import base64
import gc
import json
import os
import re
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

VERSION = "2.0.0"

IMAGENET_MEAN = (0.485, 0.456, 0.406)
IMAGENET_STD = (0.229, 0.224, 0.225)


def register_windows_cuda_dlls():
    """Add pip-installed nvidia CUDA/cuDNN DLL folders on Windows before importing ort."""
    if os.name != "nt":
        return
    roots = set()
    for sp in sys.path:
        if not sp:
            continue
        nv = Path(sp) / "nvidia"
        if nv.is_dir():
            for sub in nv.iterdir():
                for leaf in ("bin", "lib"):
                    p = sub / leaf
                    if p.is_dir():
                        roots.add(str(p))
    for d in sorted(roots):
        try:
            os.add_dll_directory(d)
        except Exception:
            pass
        os.environ["PATH"] = d + os.pathsep + os.environ.get("PATH", "")


register_windows_cuda_dlls()

try:
    import numpy as np
    from PIL import Image, ImageFilter
except ImportError as exc:
    np = None  # type: ignore
    Image = None  # type: ignore
    ImageFilter = None  # type: ignore
    _CORE_IMPORT_ERR = str(exc)
else:
    _CORE_IMPORT_ERR = ""

try:
    import onnxruntime as ort

    if hasattr(ort, "preload_dlls"):
        try:
            ort.preload_dlls()
        except Exception:
            pass
except ImportError as exc:
    ort = None  # type: ignore
    _ORT_IMPORT_ERR = str(exc)
else:
    _ORT_IMPORT_ERR = ""


def query_nvidia_gpu():
    try:
        out = subprocess.check_output(
            [
                "nvidia-smi",
                "--query-gpu=name,memory.total",
                "--format=csv,noheader,nounits",
            ],
            stderr=subprocess.DEVNULL,
            timeout=3,
        ).decode("utf-8", errors="ignore").strip()
        if out:
            first = out.splitlines()[0]
            parts = [p.strip() for p in first.split(",")]
            name = parts[0]
            vram = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else 0
            return name, vram
    except Exception:
        pass
    return "CPU", 0


def query_nvidia_free_vram_mb() -> int:
    try:
        out = subprocess.check_output(
            [
                "nvidia-smi",
                "--query-gpu=memory.free",
                "--format=csv,noheader,nounits",
            ],
            stderr=subprocess.DEVNULL,
            timeout=2,
        ).decode("utf-8", errors="ignore").strip()
        if out:
            first = out.splitlines()[0].strip()
            if first.isdigit():
                return int(first)
    except Exception:
        pass
    return 0


def _is_oom_error(exc: Exception) -> bool:
    msg = str(exc).lower()
    return any(
        token in msg
        for token in (
            "bfcarena",
            "failed to allocate",
            "bad allocation",
            "out of memory",
            "cudaerrormemoryallocation",
            "cudnn_status_alloc_failed",
        )
    )


CUTOUT_PRIORITY = ("birefnet-hr", "ben2", "birefnet", "isnet")


def discover_models(models_dir: Path):
    found = {
        "cutout": {},
        "inpaint": None,
        "inpaint_lama": None,
        "inpaint_migan": None,
        "upscale": None,
        "iclight": None,
    }
    if not models_dir.is_dir():
        return found
    for p in sorted(models_dir.glob("*.onnx")):
        name = p.name.lower()
        if re.search(r"birefnet[-_]?hr", name) and "birefnet-hr" not in found["cutout"]:
            found["cutout"]["birefnet-hr"] = p
        elif re.search(r"ben[-_]?2", name) and "ben2" not in found["cutout"]:
            found["cutout"]["ben2"] = p
        elif "birefnet" in name and "birefnet" not in found["cutout"]:
            found["cutout"]["birefnet"] = p
        elif re.search(r"is[-_]?net", name) and "isnet" not in found["cutout"]:
            found["cutout"]["isnet"] = p
        elif re.search(r"(migan|lama|inpaint)", name) and found["inpaint_migan"] is None:
            found["inpaint_migan"] = p
        elif re.search(r"(realesr|esrgan|span|swin2sr|upscale)", name) and found["upscale"] is None:
            found["upscale"] = p

    lama_exact = models_dir / "big-lama.pt"
    if lama_exact.is_file():
        found["inpaint_lama"] = lama_exact
    else:
        for p in sorted(models_dir.glob("*lama*.pt")):
            if p.is_file():
                found["inpaint_lama"] = p
                break

    found["inpaint"] = found["inpaint_lama"] or found["inpaint_migan"]

    ic_dir = models_dir / "ic-light"
    if (
        (ic_dir / "iclight_sd15_fc.safetensors").is_file()
        and (ic_dir / "sd15" / "unet" / "diffusion_pytorch_model.fp16.safetensors").is_file()
    ):
        found["iclight"] = ic_dir
    return found


def _iter_python_candidates(explicit: str = ""):
    candidates = []
    if explicit:
        candidates.append(explicit)
    candidates.append(sys.executable)
    home = Path.home()
    for base in (home / ".conda" / "envs", Path("D:/anaconda3/envs"), Path("C:/ProgramData/anaconda3/envs")):
        if base.is_dir():
            for env in sorted(base.iterdir()):
                py = env / ("python.exe" if os.name == "nt" else "bin/python")
                if py.is_file():
                    candidates.append(str(py))
    seen = set()
    for py in candidates:
        key = str(Path(py).resolve()) if Path(py).exists() else py
        if key in seen:
            continue
        seen.add(key)
        yield py


def find_iclight_python(explicit: str = ""):
    for py in _iter_python_candidates(explicit):
        try:
            r = subprocess.run(
                [py, "-c", "import torch, diffusers, safetensors; assert torch.cuda.is_available()"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=8,
            )
            if r.returncode == 0:
                return py
        except Exception:
            continue
    return None


def find_torch_cuda_python(explicit: str = ""):
    for py in _iter_python_candidates(explicit):
        try:
            r = subprocess.run(
                [py, "-c", "import torch, numpy, PIL; assert torch.cuda.is_available()"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=8,
            )
            if r.returncode == 0:
                return py
        except Exception:
            continue
    return None


def _dilate_binary_fast(mask_bool: "np.ndarray", radius: int) -> "np.ndarray":
    """O(1)-per-pixel separable 2D box dilation via NumPy cumulative sums (~2ms on 1024^2)."""
    if radius <= 0:
        return mask_bool
    h, w = mask_bool.shape
    r = min(radius, max(h, w))
    # Horizontal pass
    m = mask_bool.astype(np.int32)
    pad_x = np.pad(m, ((0, 0), (r + 1, r)), mode="constant", constant_values=0)
    cs_x = np.cumsum(pad_x, axis=1)
    horiz = (cs_x[:, 2 * r + 1 :] - cs_x[:, :w]) > 0
    # Vertical pass
    pad_y = np.pad(horiz.astype(np.int32), ((r + 1, r), (0, 0)), mode="constant", constant_values=0)
    cs_y = np.cumsum(pad_y, axis=0)
    return (cs_y[2 * r + 1 :, :] - cs_y[:h, :]) > 0


def sanitize_cutout_alpha(alpha_u8: "np.ndarray") -> "np.ndarray":
    """
    Post-process neural cutout alpha (e.g. BEN2/BiRefNet/IS-Net) to fix two
    empirical matting defects without harming real silhouettes, defringe bands, or true holes:
      1. Swin-window corner/border noise spikes: remove tiny isolated islands
         touching the outer 4px frame (area < max(64, 0.04% of image)) while
         keeping real products touching the edge and real detached parts intact.
      2. Interior high-contrast silkscreen softening (e.g. white 'CIKR' letters
         on black anodized hardware dipping to alpha 150-240): seal enclosed
         semi-opaque pockets (>=7px from any alpha<115 void and within 10px of
         solid alpha>=245 foreground) back to 255, leaving the entire 0-6px
         outer AA/defringe band, real interior holes, and large translucent
         regions untouched.
    """
    out = alpha_u8.copy()
    h, w = out.shape
    if h < 16 or w < 16:
        return out

    # 1. Suppress ultra-faint residual haze that breaks Amazon #FFFFFF borders
    out[out <= 4] = 0

    # 2. Remove tiny isolated border-touching Swin window artifacts via capped BFS
    max_island_area = max(64, int(0.0004 * w * h))
    tiny_solid_area = max(48, int(0.00012 * w * h))
    visited = np.zeros((h, w), dtype=np.uint8)
    border_mask = np.zeros((h, w), dtype=bool)
    b = min(4, h // 4, w // 4)
    border_mask[:b, :] = True
    border_mask[h - b :, :] = True
    border_mask[:, :b] = True
    border_mask[:, w - b :] = True
    seeds = np.argwhere(border_mask & (out >= 5))

    for sy, sx in seeds:
        sy_i, sx_i = int(sy), int(sx)
        if visited[sy_i, sx_i]:
            continue
        stack = [(sy_i, sx_i)]
        visited[sy_i, sx_i] = 1
        comp = []
        max_a = 0
        exceeded = False
        while stack:
            cy, cx = stack.pop()
            a_val = int(out[cy, cx])
            if a_val > max_a:
                max_a = a_val
            comp.append((cy, cx))
            if len(comp) > max_island_area:
                exceeded = True
                break
            if cy > 0 and not visited[cy - 1, cx] and out[cy - 1, cx] >= 5:
                visited[cy - 1, cx] = 1
                stack.append((cy - 1, cx))
            if cy + 1 < h and not visited[cy + 1, cx] and out[cy + 1, cx] >= 5:
                visited[cy + 1, cx] = 1
                stack.append((cy + 1, cx))
            if cx > 0 and not visited[cy, cx - 1] and out[cy, cx - 1] >= 5:
                visited[cy, cx - 1] = 1
                stack.append((cy, cx - 1))
            if cx + 1 < w and not visited[cy, cx + 1] and out[cy, cx + 1] >= 5:
                visited[cy, cx + 1] = 1
                stack.append((cy, cx + 1))
        if not exceeded and (max_a < 220 or len(comp) < tiny_solid_area):
            for cy, cx in comp:
                out[cy, cx] = 0

    # 3. Seal interior silkscreen alpha dips while keeping the full 0-6px outer
    #    AA/defringe band, true holes, and large semi-transparent areas untouched
    near_void = _dilate_binary_fast(out < 115, 6)
    near_solid = _dilate_binary_fast(out >= 245, 10)
    seal_mask = (~near_void) & near_solid & (out >= 145) & (out < 255)
    out[seal_mask] = 255

    return out


def _box_blur_float(arr: "np.ndarray", radius: int) -> "np.ndarray":
    """O(1)-per-pixel separable 2D box blur on float32 (H, W) or (H, W, C) arrays."""
    if radius <= 0:
        return arr
    h, w = arr.shape[:2]
    r = min(radius, max(h, w) - 1)
    if r <= 0:
        return arr
    k = 2 * r + 1
    if arr.ndim == 2:
        pad_x = np.pad(arr, ((0, 0), (r, r)), mode="edge")
        cs_x = np.concatenate([np.zeros((h, 1), dtype=np.float32), np.cumsum(pad_x, axis=1, dtype=np.float32)], axis=1)
        horiz = (cs_x[:, k:] - cs_x[:, :w]) / float(k)
        pad_y = np.pad(horiz, ((r, r), (0, 0)), mode="edge")
        cs_y = np.concatenate([np.zeros((1, w), dtype=np.float32), np.cumsum(pad_y, axis=0, dtype=np.float32)], axis=0)
        return (cs_y[k:, :] - cs_y[:h, :]) / float(k)
    pad_x = np.pad(arr, ((0, 0), (r, r), (0, 0)), mode="edge")
    cs_x = np.concatenate(
        [np.zeros((h, 1, arr.shape[2]), dtype=np.float32), np.cumsum(pad_x, axis=1, dtype=np.float32)],
        axis=1,
    )
    horiz = (cs_x[:, k:, :] - cs_x[:, :w, :]) / float(k)
    pad_y = np.pad(horiz, ((r, r), (0, 0), (0, 0)), mode="edge")
    cs_y = np.concatenate(
        [np.zeros((1, w, arr.shape[2]), dtype=np.float32), np.cumsum(pad_y, axis=0, dtype=np.float32)],
        axis=0,
    )
    return (cs_y[k:, :, :] - cs_y[:h, :, :]) / float(k)


def fuse_hr_and_ben2(alpha_hr_u8: "np.ndarray", alpha_ben_u8: "np.ndarray") -> "np.ndarray":
    """
    Shadow-gated consensus fusion between 2048px BiRefNet-HR-matting and 1024px BEN2:
      - BiRefNet-HR-matting excels at ultra-fine 1-2px metallic wires/hooks and inner holes,
        but tends to emit soft 10-50% translucent haze on white-table shadows & bokeh.
      - BEN2 produces crisp hard-surface product masks with ~2.5x less background shadow fog.
    Where BEN2 confirms foreground, keep full 2K HR precision (and seal interior softness).
    Where BEN2 says clean background, preserve high-confidence 2K wires (hr >= 0.52..0.72)
    while cleanly gating away milky studio shadow fog.
    """
    hr = alpha_hr_u8.astype(np.float32) / 255.0
    ben = alpha_ben_u8.astype(np.float32) / 255.0

    ben_gate = np.clip(ben / 0.14, 0.0, 1.0)
    wire_conf = np.clip((hr - 0.50) / 0.22, 0.0, 1.0)
    wire_conf = wire_conf * wire_conf * (3.0 - 2.0 * wire_conf)
    keep = np.maximum(ben_gate, wire_conf)

    # Seal interior matting translucency where BEN2 is strongly solid
    solid_boost = np.where((ben >= 0.72) & (hr >= 0.40), np.maximum(hr, ben), hr)
    fused = np.clip(solid_boost * keep, 0.0, 1.0)
    return np.clip(np.rint(fused * 255.0), 0, 255).astype(np.uint8)


def decontaminate_foreground(rgb_u8: "np.ndarray", alpha_u8: "np.ndarray") -> "np.ndarray":
    """
    Fast multi-scale foreground color decontamination (unmixing) along alpha
    boundaries. Strips background color spill / white-gray halos from semi-
    transparent pixels (0.015 < a < 0.985) using the matting equation:
        I = a * F + (1 - a) * B  =>  F_unmix = (I - (1 - a) * B_est) / a
    blended smoothly with local interior foreground propagation F_est for noise
    stability at low alpha. Solid interior pixels (a >= 251) stay 100% untouched.
    """
    h, w = alpha_u8.shape
    if h < 8 or w < 8:
        return rgb_u8.copy()

    trans = (alpha_u8 > 3) & (alpha_u8 < 251)
    if not np.any(trans):
        out = rgb_u8.copy()
        out[alpha_u8 <= 3] = 0
        return out

    fg_conf = alpha_u8 >= 245
    bg_conf = alpha_u8 <= 10
    if not np.any(fg_conf) or not np.any(bg_conf):
        out = rgb_u8.copy()
        out[alpha_u8 <= 3] = 0
        return out

    rgb_f = rgb_u8.astype(np.float32)
    a = alpha_u8.astype(np.float32) / 255.0

    # Weighted foreground color propagation (near r=5, fallback wide r=18)
    # Include medium-high alpha (>=0.55) so thin 2px bright metallic wire hooks retain
    # their own specular color rather than pulling dark body tones from 18px away.
    fg_w = np.where(fg_conf, 1.0, np.clip((a - 0.55) / 0.40, 0.0, 1.0) ** 2).astype(np.float32)
    fg_rgb = rgb_f * fg_w[:, :, None]
    fg_num_s = _box_blur_float(fg_rgb, 5)
    fg_den_s = _box_blur_float(fg_w, 5)
    fg_num_l = _box_blur_float(fg_rgb, 18)
    fg_den_l = _box_blur_float(fg_w, 18)
    fg_den = np.where(fg_den_s > 1e-3, fg_den_s, fg_den_l)
    fg_num = np.where(fg_den_s[:, :, None] > 1e-3, fg_num_s, fg_num_l)
    has_fg = fg_den > 1e-4
    f_est = np.where(
        has_fg[:, :, None],
        fg_num / np.maximum(fg_den[:, :, None], 1e-4),
        rgb_f,
    )

    # Weighted background color propagation (near r=6, fallback wide r=20)
    bg_w = np.where(bg_conf, 1.0, np.clip((0.25 - a) / 0.25, 0.0, 1.0) ** 2).astype(np.float32)
    bg_rgb = rgb_f * bg_w[:, :, None]
    bg_num_s = _box_blur_float(bg_rgb, 6)
    bg_den_s = _box_blur_float(bg_w, 6)
    bg_num_l = _box_blur_float(bg_rgb, 20)
    bg_den_l = _box_blur_float(bg_w, 20)
    bg_den = np.where(bg_den_s > 1e-3, bg_den_s, bg_den_l)
    bg_num = np.where(bg_den_s[:, :, None] > 1e-3, bg_num_s, bg_num_l)
    has_bg = bg_den > 1e-4
    b_est = np.where(
        has_bg[:, :, None],
        bg_num / np.maximum(bg_den[:, :, None], 1e-4),
        rgb_f,
    )

    # Analytical unmixing + stability blend with propagated interior foreground
    a3 = a[:, :, None]
    f_unmix = np.clip((rgb_f - (1.0 - a3) * b_est) / np.maximum(a3, 0.14), 0.0, 255.0)
    # High alpha trusts analytical unmixing (preserves crisp metallic micro-highlights);
    # low alpha leans toward clean interior foreground F_est (eliminates halo & noise).
    w_unmix = np.clip((a3 - 0.12) / 0.68, 0.0, 1.0) ** 1.4
    f_clean = np.where(
        has_bg[:, :, None],
        w_unmix * f_unmix + (1.0 - w_unmix) * f_est,
        f_est,
    )

    out = rgb_u8.copy()
    out[trans] = np.clip(np.rint(f_clean[trans]), 0, 255).astype(np.uint8)
    out[alpha_u8 <= 3] = 0
    return out


class LamaWorker:
    def __init__(self, python_exe: str, model_path: Path):
        self.python_exe = python_exe
        self.model_path = model_path
        self.worker_script = Path(__file__).resolve().parent / "lama-worker.py"
        self.lock = threading.Lock()
        self.proc = None

    def _ensure_started(self):
        if self.proc is not None and self.proc.poll() is None:
            return
        self.close()
        print(
            f"[gpu-sidecar] Starting Big-LaMa CUDA worker ({self.python_exe})...",
            flush=True,
        )
        self.proc = subprocess.Popen(
            [self.python_exe, str(self.worker_script), "--model", str(self.model_path)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=None,
            text=True,
            encoding="utf-8",
            bufsize=1,
        )
        ready_line = self.proc.stdout.readline()
        if not ready_line:
            self.close()
            raise RuntimeError("Big-LaMa worker exited before becoming ready")
        msg = json.loads(ready_line)
        if not msg.get("ready"):
            self.close()
            raise RuntimeError(f"Big-LaMa worker failed to initialize: {msg}")
        print(f"[gpu-sidecar] Big-LaMa worker ready on {msg.get('device')}", flush=True)

    def _send_request(self, payload: dict) -> dict:
        self._ensure_started()
        assert self.proc is not None and self.proc.stdin and self.proc.stdout
        self.proc.stdin.write(json.dumps(payload) + "\n")
        self.proc.stdin.flush()
        resp_line = self.proc.stdout.readline()
        if not resp_line:
            self.close()
            raise RuntimeError("Big-LaMa worker closed unexpectedly")
        return json.loads(resp_line)

    def inpaint(
        self,
        rgba_bytes: bytes,
        mask_bytes: bytes,
        width: int,
        height: int,
        max_side: int = 1024,
        feather: int = 3,
    ):
        payload = {
            "cmd": "inpaint",
            "width": width,
            "height": height,
            "image_b64": base64.b64encode(rgba_bytes).decode("ascii"),
            "mask_b64": base64.b64encode(mask_bytes).decode("ascii"),
            "max_side": int(max_side or 1024),
            "feather": int(feather if feather is not None else 3),
        }
        with self.lock:
            last_err = None
            for attempt in range(2):
                try:
                    resp = self._send_request(payload)
                    if not resp.get("ok"):
                        raise RuntimeError(resp.get("error", "Big-LaMa inference failed"))
                    out_bytes = base64.b64decode(resp["image_b64"])
                    if len(out_bytes) != width * height * 4:
                        raise RuntimeError("Big-LaMa returned mismatched RGBA buffer length")
                    provider = str(resp.get("provider") or "PyTorch-CUDA-BigLaMa")
                    model_name = str(resp.get("model") or "big-lama")
                    infer_ms = float(resp.get("time_ms") or 0.0)
                    return out_bytes, width, height, provider, model_name, infer_ms
                except (BrokenPipeError, OSError, RuntimeError) as exc:
                    last_err = exc
                    if attempt == 0 and (self.proc is None or self.proc.poll() is not None):
                        print(
                            f"[gpu-sidecar] Big-LaMa worker crashed ({exc}), restarting...",
                            flush=True,
                        )
                        self.close()
                        continue
                    raise
            raise last_err

    def close(self):
        if self.proc is not None:
            proc = self.proc
            self.proc = None
            try:
                if proc.poll() is None and proc.stdin:
                    proc.stdin.write(json.dumps({"cmd": "quit"}) + "\n")
                    proc.stdin.flush()
                    proc.wait(timeout=2)
            except Exception:
                pass
            if proc.poll() is None:
                try:
                    proc.terminate()
                    proc.wait(timeout=2)
                except Exception:
                    try:
                        proc.kill()
                    except Exception:
                        pass


class ICLightSubprocess:
    def __init__(self, python_exe: str, iclight_dir: Path):
        self.python_exe = python_exe
        self.iclight_dir = iclight_dir
        self.worker_script = Path(__file__).resolve().parent / "iclight-worker.py"
        self.lock = threading.Lock()
        self.proc = None

    def _ensure_started(self):
        if self.proc is not None and self.proc.poll() is None:
            return
        print(
            f"[gpu-sidecar] Starting IC-Light CUDA FP16 worker ({self.python_exe})...",
            flush=True,
        )
        self.proc = subprocess.Popen(
            [self.python_exe, str(self.worker_script), "--models", str(self.iclight_dir)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=None,
            text=True,
            encoding="utf-8",
            bufsize=1,
        )
        ready_line = self.proc.stdout.readline()
        if not ready_line:
            raise RuntimeError("IC-Light worker exited before becoming ready")
        msg = json.loads(ready_line)
        if not msg.get("ready"):
            raise RuntimeError(f"IC-Light worker failed to initialize: {msg}")
        print(f"[gpu-sidecar] IC-Light worker ready on {msg.get('device')}", flush=True)

    def relight(self, payload: dict):
        with self.lock:
            self._ensure_started()
            assert self.proc is not None and self.proc.stdin and self.proc.stdout
            self.proc.stdin.write(json.dumps(payload) + "\n")
            self.proc.stdin.flush()
            resp_line = self.proc.stdout.readline()
            if not resp_line:
                self.close()
                raise RuntimeError("IC-Light worker closed unexpectedly")
            resp = json.loads(resp_line)
            if not resp.get("ok"):
                raise RuntimeError(resp.get("error", "IC-Light inference failed"))
            return base64.b64decode(resp["rgbaBase64"])

    def close(self):
        if self.proc is not None:
            proc = self.proc
            self.proc = None
            try:
                proc.terminate()
                proc.wait(timeout=3)
            except Exception:
                try:
                    proc.kill()
                    proc.wait(timeout=2)
                except Exception:
                    pass


class GpuModelRuntime:
    def __init__(
        self,
        models_dir: Path,
        iclight_python: str = "",
        lama_python: str = "",
    ):
        self.models_dir = models_dir
        self.catalog = discover_models(models_dir)
        self.gpu_name, self.vram_mb = query_nvidia_gpu()
        self.lock = threading.Lock()
        self.infer_lock = threading.Lock()
        self.sessions = {}
        self.available_providers = (
            ort.get_available_providers() if ort is not None else []
        )
        self.prefer_cuda = "CUDAExecutionProvider" in self.available_providers
        self.active_provider = (
            "CUDAExecutionProvider" if self.prefer_cuda else "CPUExecutionProvider"
        )
        self.iclight_py = (
            find_iclight_python(iclight_python) if self.catalog["iclight"] is not None else None
        )
        self.iclight = (
            ICLightSubprocess(self.iclight_py, self.catalog["iclight"])
            if self.iclight_py and self.catalog["iclight"] is not None
            else None
        )
        if self.catalog["inpaint_lama"] is not None:
            self.lama_py = (
                find_torch_cuda_python(lama_python)
                if lama_python
                else (self.iclight_py or find_torch_cuda_python())
            )
        else:
            self.lama_py = None
        self.lama = (
            LamaWorker(self.lama_py, self.catalog["inpaint_lama"])
            if self.lama_py and self.catalog["inpaint_lama"] is not None
            else None
        )

    def inpaint_engines(self):
        engines = []
        if self.lama is not None:
            engines.append("big-lama")
        if (
            ort is not None
            and np is not None
            and Image is not None
            and self.catalog["inpaint_migan"] is not None
        ):
            engines.append("migan")
        return engines

    def capabilities(self):
        caps = []
        if ort is not None and np is not None and Image is not None:
            if self.catalog["cutout"]:
                caps.append("cutout")
        if self.inpaint_engines():
            caps.append("inpaint")
        if ort is not None and np is not None and Image is not None:
            if self.catalog["upscale"] is not None:
                caps.append("upscale")
        if self.iclight is not None:
            caps.append("relight")
        return caps

    def summary(self):
        inpaint_engines = self.inpaint_engines()
        primary_inpaint = (
            "big-lama"
            if "big-lama" in inpaint_engines
            else ("migan" if "migan" in inpaint_engines else None)
        )
        return {
            "ok": True,
            "version": VERSION,
            "device": (
                f"{self.gpu_name} ({self.vram_mb // 1024}GB CUDA)"
                if self.prefer_cuda and self.vram_mb
                else self.gpu_name
            ),
            "provider": self.active_provider,
            "vramMB": self.vram_mb,
            "capabilities": self.capabilities(),
            "models": {
                "cutout": [
                    m for m in CUTOUT_PRIORITY if m in self.catalog["cutout"]
                ]
                + sorted(
                    m for m in self.catalog["cutout"] if m not in CUTOUT_PRIORITY
                ),
                "inpaint": primary_inpaint,
                "upscale": self.catalog["upscale"].name if self.catalog["upscale"] else None,
                "relight": "ic-light-sd15-fc" if self.iclight is not None else None,
            },
            "engines": {
                "inpaint": inpaint_engines,
            },
            "runtimeReady": (ort is not None and np is not None and Image is not None)
            or self.lama is not None,
        }

    def release_vram(self, keep_keys=(), close_workers: bool = True):
        """Release resident GPU workers and unused ONNX sessions to reclaim VRAM."""
        freed = []
        if close_workers:
            if self.iclight is not None and self.iclight.proc is not None:
                self.iclight.close()
                freed.append("ic-light")
            if self.lama is not None and self.lama.proc is not None:
                self.lama.close()
                freed.append("big-lama")
        keep = set(keep_keys)
        with self.lock:
            drop_keys = [k for k in list(self.sessions.keys()) if k not in keep]
            for k in drop_keys:
                self.sessions.pop(k, None)
                freed.append(k)
        if freed:
            gc.collect()
            print(
                f"[gpu-sidecar] Reclaimed VRAM from idle modules: {', '.join(freed)}",
                flush=True,
            )

    def _ensure_vram_for_2k(self):
        """Ensure sufficient contiguous GPU VRAM before running heavy 2048px BiRefNet-HR."""
        if not self.prefer_cuda:
            return
        has_heavy_resident = (
            (self.iclight is not None and self.iclight.proc is not None)
            or (self.lama is not None and self.lama.proc is not None)
            or ("upscale" in self.sessions)
            or ("inpaint:migan" in self.sessions)
        )
        if not has_heavy_resident:
            return
        free_mb = query_nvidia_free_vram_mb()
        if free_mb and free_mb < 15500:
            self.release_vram(
                keep_keys=("cutout:birefnet-hr", "cutout:ben2"),
                close_workers=True,
            )

    def _get_session(self, key: str, path: Path):
        if ort is None:
            raise RuntimeError(f"onnxruntime unavailable: {_ORT_IMPORT_ERR}")
        with self.lock:
            if key in self.sessions:
                return self.sessions[key]
            opts = ort.SessionOptions()
            opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
            opts.log_severity_level = 3
            providers = (
                [
                    (
                        "CUDAExecutionProvider",
                        {
                            "arena_extend_strategy": "kSameAsRequested",
                            "cudnn_conv_algo_search": "HEURISTIC",
                        },
                    ),
                    "CPUExecutionProvider",
                ]
                if self.prefer_cuda
                else ["CPUExecutionProvider"]
            )
            sess = ort.InferenceSession(str(path), sess_options=opts, providers=providers)
            used = sess.get_providers()[0] if sess.get_providers() else "CPUExecutionProvider"
            self.active_provider = used
            self.sessions[key] = (sess, used)
            print(f"[gpu-sidecar] Loaded {key} ({path.name}) on {used}", flush=True)
            return sess, used

    def _infer_matte_letterboxed(
        self,
        sess,
        in_meta,
        out_name: str,
        rgb_np: "np.ndarray",
        infer_w: int,
        infer_h: int,
        model: str,
        shrink_arena: bool = False,
    ) -> "np.ndarray":
        """Run matting ONNX with aspect-ratio-preserving edge-replicated letterboxing."""
        h, w = rgb_np.shape[:2]
        scale = min(infer_w / float(w), infer_h / float(h))
        new_w = max(1, min(infer_w, int(round(w * scale))))
        new_h = max(1, min(infer_h, int(round(h * scale))))
        pad_x = (infer_w - new_w) // 2
        pad_y = (infer_h - new_h) // 2

        resample = Image.Resampling.LANCZOS if scale < 1.0 else Image.Resampling.BILINEAR
        resized = np.asarray(
            Image.fromarray(rgb_np, mode="RGB").resize((new_w, new_h), resample),
            dtype=np.uint8,
        )
        if new_w != infer_w or new_h != infer_h:
            padded = np.pad(
                resized,
                ((pad_y, infer_h - new_h - pad_y), (pad_x, infer_w - new_w - pad_x), (0, 0)),
                mode="edge",
            )
        else:
            padded = resized

        arr = padded.astype(np.float32) / 255.0
        if model == "isnet":
            arr = arr - 0.5
        else:
            mean = np.array(IMAGENET_MEAN, dtype=np.float32).reshape((1, 1, 3))
            std = np.array(IMAGENET_STD, dtype=np.float32).reshape((1, 1, 3))
            arr = (arr - mean) / std

        want_fp16 = "float16" in str(getattr(in_meta, "type", "")).lower()
        inp = np.transpose(arr, (2, 0, 1))[None, ...].astype(
            np.float16 if want_fp16 else np.float32, copy=False
        )
        run_opts = None
        if shrink_arena and ort is not None:
            run_opts = ort.RunOptions()
            run_opts.add_run_config_entry("memory.enable_memory_arena_shrinkage", "gpu:0")
        out = sess.run([out_name], {in_meta.name: inp}, run_options=run_opts)[0]
        matte = np.squeeze(out).astype(np.float32, copy=False)
        if matte.ndim == 3:
            matte = matte[0]

        lo = float(np.nanmin(matte))
        hi = float(np.nanmax(matte))
        # Auto-sigmoid when raw logits lie outside [0, 1]
        if lo < -0.15 or hi > 1.15:
            matte = 1.0 / (1.0 + np.exp(-np.clip(matte, -20.0, 20.0)))
            lo = float(np.nanmin(matte))
            hi = float(np.nanmax(matte))
        if hi - lo > 1e-4 and (lo > 0.02 or hi < 0.98):
            matte = (matte - lo) / (hi - lo)

        # Un-letterbox exact active region back to original aspect ratio
        mh, mw = matte.shape[:2]
        if (mw, mh) != (infer_w, infer_h):
            sx = mw / float(infer_w)
            sy = mh / float(infer_h)
            cx0 = max(0, int(round(pad_x * sx)))
            cy0 = max(0, int(round(pad_y * sy)))
            cx1 = min(mw, max(cx0 + 1, int(round((pad_x + new_w) * sx))))
            cy1 = min(mh, max(cy0 + 1, int(round((pad_y + new_h) * sy))))
            cropped = matte[cy0:cy1, cx0:cx1]
        else:
            cropped = matte[pad_y : pad_y + new_h, pad_x : pad_x + new_w]

        alpha_crop = np.clip(np.rint(cropped * 255.0), 0, 255).astype(np.uint8)
        if alpha_crop.shape[1] == w and alpha_crop.shape[0] == h:
            return alpha_crop
        return np.asarray(
            Image.fromarray(alpha_crop, mode="L").resize((w, h), Image.Resampling.BILINEAR),
            dtype=np.uint8,
        )

    @staticmethod
    def _pick_output_name(sess) -> str:
        out_name = sess.get_outputs()[0].name
        for o in sess.get_outputs():
            if re.search(r"(alpha|mask|matte|output_image)", o.name, re.I):
                return o.name
        return out_name

    @staticmethod
    def _infer_dims(in_meta, default_side: int):
        shape = in_meta.shape
        ih = int(shape[2]) if len(shape) == 4 and isinstance(shape[2], int) and shape[2] >= 128 else default_side
        iw = int(shape[3]) if len(shape) == 4 and isinstance(shape[3], int) and shape[3] >= 128 else default_side
        return iw, ih

    def run_cutout(
        self,
        rgba_bytes: bytes,
        width: int,
        height: int,
        model: str = "birefnet-hr",
        crop_zoom: bool = True,
        decontaminate: bool = True,
    ):
        with self.infer_lock:
            return self._run_cutout_locked(
                rgba_bytes,
                width,
                height,
                model=model,
                crop_zoom=crop_zoom,
                decontaminate=decontaminate,
            )

    def _run_cutout_locked(
        self,
        rgba_bytes: bytes,
        width: int,
        height: int,
        model: str = "birefnet-hr",
        crop_zoom: bool = True,
        decontaminate: bool = True,
    ):
        cutouts = self.catalog["cutout"]
        if model not in cutouts:
            # Pick best available commercial model: birefnet-hr -> ben2 -> birefnet -> isnet
            for fallback in CUTOUT_PRIORITY:
                if fallback in cutouts:
                    model = fallback
                    break
            else:
                raise RuntimeError("No cutout ONNX model found in models/")

        is_2k = model == "birefnet-hr"
        if is_2k:
            self._ensure_vram_for_2k()

        rgba_arr = np.frombuffer(rgba_bytes, dtype=np.uint8).reshape((height, width, 4)).copy()
        rgb_full = rgba_arr[:, :, :3]

        def _execute_cutout(active_model: str):
            active_2k = active_model == "birefnet-hr"
            sess, used = self._get_session(f"cutout:{active_model}", cutouts[active_model])
            in_meta = sess.get_inputs()[0]
            infer_w, infer_h = self._infer_dims(in_meta, 2048 if active_2k else 1024)
            out_name = self._pick_output_name(sess)

            t_infer = time.perf_counter()

            # Two-Stage Crop-Zoom + BEN2 Shadow-Gated Consensus:
            # Always run fast 1024px BEN2 alongside 2048px BiRefNet-HR (~0.3-0.8s) so we can:
            #   1. Locate ROI for Crop-Zoom when crop_zoom=True (single product), AND
            #   2. Fuse BEN2's shadow-clean hard-surface mask with BiRefNet-HR's 2K wire/edge matte
            #      to eliminate soft studio shadow fog while preserving fine 1-2px details.
            roi_box = None
            alpha_p1 = None
            alpha_ben = None
            if active_2k and "ben2" in cutouts and min(width, height) >= 128:
                loc_sess, _ = self._get_session("cutout:ben2", cutouts["ben2"])
                loc_in = loc_sess.get_inputs()[0]
                lw, lh = self._infer_dims(loc_in, 1024)
                loc_out = self._pick_output_name(loc_sess)
                alpha_ben = self._infer_matte_letterboxed(
                    loc_sess, loc_in, loc_out, rgb_full, lw, lh, "ben2", shrink_arena=True
                )
                alpha_p1 = alpha_ben
            elif crop_zoom and min(width, height) >= 128:
                if active_2k:
                    loc_model = next((m for m in ("birefnet", "isnet") if m in cutouts), None)
                    if loc_model is not None:
                        loc_sess, _ = self._get_session(f"cutout:{loc_model}", cutouts[loc_model])
                        loc_in = loc_sess.get_inputs()[0]
                        lw, lh = self._infer_dims(loc_in, 1024)
                        loc_out = self._pick_output_name(loc_sess)
                        alpha_p1 = self._infer_matte_letterboxed(
                            loc_sess, loc_in, loc_out, rgb_full, lw, lh, loc_model, shrink_arena=True
                        )
                else:
                    alpha_p1 = self._infer_matte_letterboxed(
                        sess, in_meta, out_name, rgb_full, infer_w, infer_h, active_model, shrink_arena=False
                    )

            if crop_zoom and alpha_p1 is not None and min(width, height) >= 128:
                ys, xs = np.nonzero(alpha_p1 >= 12)
                if ys.size > 64:
                    x0, x1 = int(xs.min()), int(xs.max()) + 1
                    y0, y1 = int(ys.min()), int(ys.max()) + 1
                    bw = x1 - x0
                    bh = y1 - y0
                    pad_frac = 0.14 if active_2k else 0.10
                    pad = max(32 if active_2k else 24, int(round(max(bw, bh) * pad_frac)))
                    rx0 = max(0, x0 - pad)
                    ry0 = max(0, y0 - pad)
                    rx1 = min(width, x1 + pad)
                    ry1 = min(height, y1 + pad)
                    roi_w = rx1 - rx0
                    roi_h = ry1 - ry0
                    if (
                        roi_w >= 64
                        and roi_h >= 64
                        and max(roi_w / float(width), roi_h / float(height)) <= 0.82
                    ):
                        roi_box = (rx0, ry0, rx1, ry1)

            if roi_box is not None:
                rx0, ry0, rx1, ry1 = roi_box
                roi_w, roi_h = rx1 - rx0, ry1 - ry0
                alpha_roi = self._infer_matte_letterboxed(
                    sess,
                    in_meta,
                    out_name,
                    rgb_full[ry0:ry1, rx0:rx1],
                    infer_w,
                    infer_h,
                    active_model,
                    shrink_arena=active_2k,
                )
                # Smooth border feather inside ROI margins prevents any rectangular seam
                feather = max(8, min(32, int(round(min(roi_w, roi_h) * 0.03))))
                wy = np.ones(roi_h, dtype=np.float32)
                wx = np.ones(roi_w, dtype=np.float32)
                ramp = np.linspace(0.0, 1.0, feather, dtype=np.float32)
                if ry0 > 0:
                    wy[:feather] = ramp
                if ry1 < height:
                    wy[-feather:] = ramp[::-1]
                if rx0 > 0:
                    wx[:feather] = ramp
                if rx1 < width:
                    wx[-feather:] = ramp[::-1]
                blend = wy[:, None] * wx[None, :]
                base_alpha = np.zeros((height, width), dtype=np.float32) if active_2k else alpha_p1.astype(np.float32)
                base_alpha[ry0:ry1, rx0:rx1] = (
                    blend * alpha_roi.astype(np.float32)
                    + (1.0 - blend) * base_alpha[ry0:ry1, rx0:rx1]
                )
                alpha_full = np.clip(np.rint(base_alpha), 0, 255).astype(np.uint8)
            elif alpha_p1 is not None and not active_2k:
                alpha_full = alpha_p1
            else:
                # Full-frame 2048px BiRefNet-HR (kit mode or subject filling >82% of frame)
                alpha_full = self._infer_matte_letterboxed(
                    sess,
                    in_meta,
                    out_name,
                    rgb_full,
                    infer_w,
                    infer_h,
                    active_model,
                    shrink_arena=active_2k,
                )

            if active_2k and alpha_ben is not None:
                alpha_full = fuse_hr_and_ben2(alpha_full, alpha_ben)

            return alpha_full, used, active_model, (time.perf_counter() - t_infer) * 1000.0

        try:
            alpha_full, used, model_used, infer_ms = _execute_cutout(model)
        except Exception as exc:
            if not _is_oom_error(exc):
                raise
            print(
                f"[gpu-sidecar] Cutout ({model}) hit GPU VRAM limit ({exc}); reclaiming VRAM and retrying...",
                flush=True,
            )
            self.release_vram(keep_keys=(), close_workers=True)
            try:
                alpha_full, used, model_used, infer_ms = _execute_cutout(model)
            except Exception as retry_exc:
                if is_2k and _is_oom_error(retry_exc):
                    fb = next((m for m in ("ben2", "birefnet", "isnet") if m in cutouts), None)
                    if fb is not None:
                        print(
                            f"[gpu-sidecar] 2K retry still OOM; falling back cleanly to {fb}",
                            flush=True,
                        )
                        self.release_vram(keep_keys=(), close_workers=True)
                        alpha_full, used, model_used, infer_ms = _execute_cutout(fb)
                    else:
                        raise
                else:
                    raise

        alpha_full = sanitize_cutout_alpha(alpha_full)

        # Strip background color spill / white-gray halo along semi-transparent edges
        if decontaminate:
            rgba_arr[:, :, :3] = decontaminate_foreground(rgb_full, alpha_full)

        # Preserve original transparency if caller already masked regions
        orig_a = rgba_arr[:, :, 3].astype(np.uint16)
        rgba_arr[:, :, 3] = ((orig_a * alpha_full.astype(np.uint16) + 127) // 255).astype(np.uint8)
        return rgba_arr.tobytes(), width, height, used, model_used, infer_ms

    def _run_inpaint_migan(
        self, rgba_bytes: bytes, mask_bytes: bytes, width: int, height: int
    ):
        path = self.catalog["inpaint_migan"]
        if path is None:
            raise RuntimeError("No MI-GAN inpaint ONNX model found in models/")
        sess, used = self._get_session("inpaint:migan", path)
        inputs = sess.get_inputs()
        in0 = inputs[0]
        shape = in0.shape
        target_h = int(shape[2]) if len(shape) == 4 and isinstance(shape[2], int) else height
        target_w = int(shape[3]) if len(shape) == 4 and isinstance(shape[3], int) else width

        rgba_arr = np.frombuffer(rgba_bytes, dtype=np.uint8).reshape((height, width, 4))
        mask_arr = np.frombuffer(mask_bytes, dtype=np.uint8).reshape((height, width))
        mask_bin = mask_arr > 0

        if not np.any(mask_bin):
            return rgba_arr.tobytes(), width, height, used, "migan", 0.0

        rgb_img = Image.fromarray(rgba_arr[:, :, :3], mode="RGB")
        mask_img = Image.fromarray(mask_bin.astype(np.uint8) * 255, mode="L")
        if (target_w, target_h) != (width, height):
            is_downscale = target_w < width or target_h < height
            rgb_resample = (
                Image.Resampling.BOX if is_downscale else Image.Resampling.BILINEAR
            )
            mask_resample = (
                Image.Resampling.BOX if is_downscale else Image.Resampling.NEAREST
            )
            # Paired BOX downsampling avoids bilinear bleed from corrupted hole pixels into known context
            rgb_img = rgb_img.resize((target_w, target_h), rgb_resample)
            mask_img = mask_img.resize((target_w, target_h), mask_resample)

        rgb = np.asarray(rgb_img, dtype=np.float32)
        hole = np.asarray(mask_img, dtype=np.uint8) > 0

        is_migan_4ch = len(inputs) == 1 and len(shape) == 4 and shape[1] == 4
        t_infer = time.perf_counter()
        if is_migan_4ch:
            known = (~hole).astype(np.float32)
            ch0 = known - 0.5
            rgb_norm = (rgb / 127.5 - 1.0) * known[:, :, None]
            tensor = np.concatenate(
                [ch0[None, ...], np.transpose(rgb_norm, (2, 0, 1))], axis=0
            )[None, ...].astype(np.float32)
            out = sess.run(None, {in0.name: tensor})[0]
        else:
            # Standard 2-input LaMa style
            img_t = np.transpose(rgb / 255.0, (2, 0, 1))[None, ...].astype(np.float32)
            msk_t = hole.astype(np.float32)[None, None, ...]
            out = sess.run(None, {inputs[0].name: img_t, inputs[1].name: msk_t})[0]
        infer_ms = (time.perf_counter() - t_infer) * 1000.0

        pred = np.squeeze(out).astype(np.float32)
        if pred.ndim == 3 and pred.shape[0] == 3:
            pred = np.transpose(pred, (1, 2, 0))
        if is_migan_4ch:
            # 4-channel MI-GAN always outputs [-1, 1] (may overshoot slightly >1.5 on bright studio whites)
            pred = np.clip(pred, -1.0, 1.0) * 127.5 + 127.5
        else:
            lo, hi = float(np.nanmin(pred)), float(np.nanmax(pred))
            if hi <= 2.5 and lo < -0.25:
                pred = np.clip(pred, -1.0, 1.0) * 127.5 + 127.5
            elif hi <= 1.5 and lo >= -0.25:
                pred = np.clip(pred, 0.0, 1.0) * 255.0
        pred_u8 = np.clip(np.rint(pred), 0, 255).astype(np.uint8)
        if (target_w, target_h) != (width, height):
            pred_u8 = np.asarray(
                Image.fromarray(pred_u8, mode="RGB").resize(
                    (width, height), Image.Resampling.BILINEAR
                ),
                dtype=np.uint8,
            )
        out_rgba = rgba_arr.copy()
        out_rgba[:, :, :3] = np.where(mask_bin[:, :, None], pred_u8, rgba_arr[:, :, :3])
        return out_rgba.tobytes(), width, height, used, "migan", infer_ms

    def run_inpaint(
        self,
        rgba_bytes: bytes,
        mask_bytes: bytes,
        width: int,
        height: int,
        engine: str = "auto",
        max_side: int = 1024,
        feather: int = 3,
    ):
        with self.infer_lock:
            eng = str(engine or "auto").strip().lower()
            if eng in ("auto", "big-lama", "lama"):
                if self.lama is not None:
                    try:
                        return self.lama.inpaint(
                            rgba_bytes,
                            mask_bytes,
                            width,
                            height,
                            max_side=max_side,
                            feather=feather,
                        )
                    except Exception as exc:
                        if eng == "auto" and self.catalog["inpaint_migan"] is not None:
                            print(
                                f"[gpu-sidecar] Big-LaMa failed ({exc}), falling back to MI-GAN",
                                flush=True,
                            )
                            return self._run_inpaint_migan(rgba_bytes, mask_bytes, width, height)
                        raise
                if eng == "auto" and self.catalog["inpaint_migan"] is not None:
                    return self._run_inpaint_migan(rgba_bytes, mask_bytes, width, height)
                raise RuntimeError("Big-LaMa model or CUDA PyTorch runtime unavailable")
            if eng == "migan":
                return self._run_inpaint_migan(rgba_bytes, mask_bytes, width, height)
            raise ValueError(f"Unknown inpaint engine: {engine}")

    def run_upscale(self, rgba_bytes: bytes, width: int, height: int, target_scale: int = 2):
        with self.infer_lock:
            return self._run_upscale_locked(rgba_bytes, width, height, target_scale)

    def _run_upscale_locked(self, rgba_bytes: bytes, width: int, height: int, target_scale: int = 2):
        path = self.catalog["upscale"]
        if path is None:
            raise RuntimeError("No upscale ONNX model found in models/")

        rgba_arr = np.frombuffer(rgba_bytes, dtype=np.uint8).reshape((height, width, 4))
        rgb = rgba_arr[:, :, :3].astype(np.float32) / 255.0
        alpha = rgba_arr[:, :, 3]

        # Pad to multiple of 4 for clean convolutions
        pw = ((width + 3) // 4) * 4
        ph = ((height + 3) // 4) * 4
        if pw != width or ph != height:
            rgb = np.pad(rgb, ((0, ph - height), (0, pw - width), (0, 0)), mode="edge")

        inp = np.transpose(rgb, (2, 0, 1))[None, ...].astype(np.float32)

        def _exec_upscale():
            sess, used = self._get_session("upscale", path)
            in_name = sess.get_inputs()[0].name
            out_name = sess.get_outputs()[0].name
            run_opts = None
            if ort is not None:
                run_opts = ort.RunOptions()
                run_opts.add_run_config_entry("memory.enable_memory_arena_shrinkage", "gpu:0")
            out = sess.run([out_name], {in_name: inp}, run_options=run_opts)[0]
            return out, used

        try:
            out, used = _exec_upscale()
        except Exception as exc:
            if not _is_oom_error(exc):
                raise
            print(f"[gpu-sidecar] Upscale hit VRAM limit ({exc}); reclaiming VRAM and retrying...", flush=True)
            self.release_vram(keep_keys=(), close_workers=True)
            out, used = _exec_upscale()

        pred = np.squeeze(out).astype(np.float32)
        if pred.ndim == 3 and pred.shape[0] == 3:
            pred = np.transpose(pred, (1, 2, 0))

        model_scale = max(1, int(round(pred.shape[0] / ph)))
        crop_h = height * model_scale
        crop_w = width * model_scale
        pred = pred[:crop_h, :crop_w, :]
        pred = np.clip(pred, 0.0, 1.0)

        out_w = width * target_scale
        out_h = height * target_scale

        # Exact 2x2 area box filter super-sampling when 4x model targets 2x output
        if model_scale == 4 and target_scale == 2:
            pred = pred.reshape(out_h, 2, out_w, 2, 3).mean(axis=(1, 3))
            rgb_out = np.clip(np.rint(pred * 255.0), 0, 255).astype(np.uint8)
        elif model_scale == target_scale:
            rgb_out = np.clip(np.rint(pred * 255.0), 0, 255).astype(np.uint8)
        else:
            raw_u8 = np.clip(np.rint(pred * 255.0), 0, 255).astype(np.uint8)
            rgb_out = np.asarray(
                Image.fromarray(raw_u8, mode="RGB").resize(
                    (out_w, out_h), Image.Resampling.LANCZOS
                ),
                dtype=np.uint8,
            )

        alpha_out = np.asarray(
            Image.fromarray(alpha, mode="L").resize(
                (out_w, out_h), Image.Resampling.BILINEAR
            ),
            dtype=np.uint8,
        )
        out_rgba = np.empty((out_h, out_w, 4), dtype=np.uint8)
        out_rgba[:, :, :3] = rgb_out
        out_rgba[:, :, 3] = alpha_out
        return out_rgba.tobytes(), out_w, out_h, used

    def run_relight(self, payload: dict):
        if self.iclight is None:
            raise RuntimeError("IC-Light model or CUDA PyTorch runtime unavailable")
        with self.infer_lock:
            try:
                return self.iclight.relight(payload)
            except Exception as exc:
                if not _is_oom_error(exc):
                    raise
                print(f"[gpu-sidecar] IC-Light hit VRAM limit ({exc}); reclaiming VRAM and retrying...", flush=True)
                self.release_vram(keep_keys=(), close_workers=True)
                return self.iclight.relight(payload)


def make_handler(token: str, runtime: GpuModelRuntime):
    class SidecarHandler(BaseHTTPRequestHandler):
        def _cors(self):
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
            self.send_header(
                "Access-Control-Expose-Headers",
                "x-image-width, x-image-height, x-provider, x-model, x-time-ms, x-infer-ms, x-elapsed-ms",
            )

        def _authorized(self):
            if not token:
                return True
            return self.headers.get("Authorization") == f"Bearer {token}"

        def _send_json(self, code: int, obj: dict):
            payload = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self._cors()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def do_OPTIONS(self):
            self.send_response(204)
            self._cors()
            self.end_headers()

        def do_GET(self):
            if self.path.split("?")[0] != "/health":
                self._send_json(404, {"error": "not found"})
                return
            if not self._authorized():
                self._send_json(401, {"error": "unauthorized"})
                return
            self._send_json(200, runtime.summary())

        def do_POST(self):
            if not self._authorized():
                self._send_json(401, {"error": "unauthorized"})
                return
            task = self.path.split("?")[0].removeprefix("/v1/")
            if task not in ("cutout", "inpaint", "upscale", "relight"):
                self._send_json(404, {"error": f"unknown task: {task}"})
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length)
                data = json.loads(raw.decode("utf-8"))
                width = int(data.get("width", 0))
                height = int(data.get("height", 0))
                rgba = base64.b64decode(data.get("rgbaBase64", ""))
                if width <= 0 or height <= 0 or len(rgba) != width * height * 4:
                    self._send_json(400, {"error": "invalid image dimensions or buffer"})
                    return

                t0 = time.perf_counter()
                model_used = ""
                infer_ms = None
                if task == "cutout":
                    model = str(data.get("model", "birefnet-hr")).lower()
                    crop_zoom = bool(data.get("cropZoom", True))
                    decontaminate = bool(data.get("decontaminate", True))
                    out, ow, oh, prov, model_used, infer_ms = runtime.run_cutout(
                        rgba,
                        width,
                        height,
                        model,
                        crop_zoom=crop_zoom,
                        decontaminate=decontaminate,
                    )
                elif task == "inpaint":
                    mask = base64.b64decode(data.get("maskBase64", ""))
                    if len(mask) != width * height:
                        self._send_json(400, {"error": "invalid mask buffer"})
                        return
                    engine = str(data.get("engine", "auto"))
                    max_side = int(data.get("max_side", data.get("maxSide", 1024)))
                    feather = int(data.get("feather", 3))
                    out, ow, oh, prov, model_used, infer_ms = runtime.run_inpaint(
                        rgba,
                        mask,
                        width,
                        height,
                        engine=engine,
                        max_side=max_side,
                        feather=feather,
                    )
                elif task == "upscale":
                    scale = int(data.get("targetScale", 2))
                    out, ow, oh, prov = runtime.run_upscale(rgba, width, height, scale)
                    model_used = runtime.catalog["upscale"].name if runtime.catalog["upscale"] else "upscale"
                else:
                    if runtime.iclight is None:
                        self._send_json(503, {"error": "IC-Light model or CUDA PyTorch runtime unavailable"})
                        return
                    out = runtime.run_relight(data)
                    ow, oh, prov = width, height, "PyTorch-CUDA-ICLight"
                    model_used = "ic-light-sd15-fc"

                elapsed_ms = int((time.perf_counter() - t0) * 1000)
                self.send_response(200)
                self._cors()
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("x-image-width", str(ow))
                self.send_header("x-image-height", str(oh))
                self.send_header("x-provider", prov)
                if model_used:
                    self.send_header("x-model", model_used)
                self.send_header("x-time-ms", str(elapsed_ms))
                if infer_ms is not None:
                    self.send_header("x-infer-ms", f"{infer_ms:.1f}")
                self.send_header("x-elapsed-ms", str(elapsed_ms))
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)
            except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
                return
            except Exception as exc:
                try:
                    self._send_json(500, {"error": str(exc)})
                except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
                    return

        def address_string(self):
            return self.client_address[0]

        def log_message(self, fmt, *args):
            print(f"[gpu-sidecar] {self.address_string()} - {fmt % args}", flush=True)

    return SidecarHandler


def main():
    parser = argparse.ArgumentParser(description="Pic Local RTX 3090 GPU Sidecar Server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=7865)
    parser.add_argument("--token", default="")
    parser.add_argument("--models", "--models-dir", dest="models", default="models")
    parser.add_argument("--ic-light-python", default="")
    parser.add_argument("--lama-python", default="")
    args = parser.parse_args()

    models_dir = Path(args.models).resolve()
    runtime = GpuModelRuntime(
        models_dir,
        iclight_python=args.ic_light_python,
        lama_python=args.lama_python,
    )
    info = runtime.summary()
    server = ThreadingHTTPServer((args.host, args.port), make_handler(args.token, runtime))
    print(
        f"[gpu-sidecar] Listening on http://{args.host}:{args.port} "
        f"device={info['device']} provider={info['provider']} "
        f"caps={info['capabilities']} models={info['models']} engines={info['engines']}",
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        if runtime.lama is not None:
            runtime.lama.close()
        if runtime.iclight is not None:
            runtime.iclight.close()
        server.server_close()


if __name__ == "__main__":
    main()
