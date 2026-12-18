#!/usr/bin/env python3
"""
CIKR Real-Product End-to-End GPU Quality & 20-Image Stress Benchmark.

Runs under `.venv-gpu\\Scripts\\python.exe` against shared local models (`E:\\codexproj\\Pic\\models`):
  - Part A: IC-Light Physical Relighting Quantitative Audit (3 materials x 3 presets = 9 runs)
            Albedo stability, directional contrast, rim lift, chroma drift, sharpness, alpha lock.
  - Part B: 20-Image Consecutive E2E GPU Stress Test
            BEN2 FP16 (CUDA ORT) -> Real-ESRGAN 4x->2x (CUDA ORT) -> IC-Light SD1.5 FP16 (CUDA PyTorch)
            with per-stage latencies, VRAM leak audit (before / img1 / img10 / img20 / after shutdown),
            dark-backdrop halo check, and Amazon pure-white outer-border compliance check.
  - Saves visual audit strip to `E:\\codexproj\\Pic\\output\\cikr-e2e-audit.png`.
"""

import argparse
import base64
import gc
import importlib.util
import json
import math
import os
import subprocess
import sys
import time
from pathlib import Path

_SIDECAR_SPEC = importlib.util.spec_from_file_location(
    "gpu_sidecar_mod", Path(__file__).resolve().parent / "gpu-sidecar.py"
)
_SIDECAR_MOD = importlib.util.module_from_spec(_SIDECAR_SPEC)
assert _SIDECAR_SPEC and _SIDECAR_SPEC.loader
_SIDECAR_SPEC.loader.exec_module(_SIDECAR_MOD)
sanitize_cutout_alpha = _SIDECAR_MOD.sanitize_cutout_alpha

IMAGENET_MEAN = (0.485, 0.456, 0.406)
IMAGENET_STD = (0.229, 0.224, 0.225)


def register_windows_cuda_dlls():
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

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont
import onnxruntime as ort

if hasattr(ort, "preload_dlls"):
    try:
        ort.preload_dlls()
    except Exception:
        pass


def query_vram_mb() -> int:
    try:
        out = (
            subprocess.check_output(
                [
                    "nvidia-smi",
                    "--query-gpu=memory.used",
                    "--format=csv,noheader,nounits",
                ],
                stderr=subprocess.DEVNULL,
                timeout=3,
            )
            .decode("utf-8", errors="ignore")
            .strip()
        )
        first = out.splitlines()[0].strip()
        return int(first)
    except Exception:
        return -1


def find_iclight_python(explicit: str = "") -> str:
    candidates = []
    if explicit:
        candidates.append(explicit)
    candidates.append(sys.executable)
    home = Path.home()
    for base in (
        home / ".conda" / "envs",
        Path("D:/anaconda3/envs"),
        Path("C:/ProgramData/anaconda3/envs"),
    ):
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
        try:
            r = subprocess.run(
                [
                    py,
                    "-c",
                    "import torch, diffusers, safetensors; assert torch.cuda.is_available()",
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=10,
            )
            if r.returncode == 0:
                return py
        except Exception:
            continue
    raise RuntimeError("No CUDA PyTorch + diffusers Python found for iclight-worker.py")


class ICLightClient:
    def __init__(self, python_exe: str, worker_script: Path, iclight_dir: Path):
        self.proc = subprocess.Popen(
            [python_exe, str(worker_script), "--models", str(iclight_dir)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=sys.stderr,
            text=True,
            encoding="utf-8",
            bufsize=1,
        )
        ready_line = self.proc.stdout.readline()
        if not ready_line:
            raise RuntimeError("iclight-worker exited before ready")
        msg = json.loads(ready_line)
        if not msg.get("ready"):
            raise RuntimeError(f"iclight-worker failed: {msg}")

    def relight(
        self,
        rgba: np.ndarray,
        preset: str = "dark-rim",
        strength: int = 45,
        angle: float = -42.0,
        rim: int = 52,
        wrap: int = 22,
        env_color=None,
        steps: int = 18,
        seed: int = 12345,
    ):
        h, w, _ = rgba.shape
        req = {
            "width": w,
            "height": h,
            "rgbaBase64": base64.b64encode(rgba.tobytes()).decode("ascii"),
            "preset": preset,
            "strength": strength,
            "angle": angle,
            "rim": rim,
            "wrap": wrap,
            "envColor": env_color or [32, 36, 44],
            "steps": steps,
            "seed": seed,
        }
        t0 = time.perf_counter()
        self.proc.stdin.write(json.dumps(req) + "\n")
        self.proc.stdin.flush()
        resp_line = self.proc.stdout.readline()
        wall_ms = (time.perf_counter() - t0) * 1000.0
        if not resp_line:
            raise RuntimeError("iclight-worker closed unexpectedly")
        resp = json.loads(resp_line)
        if not resp.get("ok"):
            raise RuntimeError(resp.get("error", "IC-Light error"))
        out = np.frombuffer(base64.b64decode(resp["rgbaBase64"]), dtype=np.uint8).reshape(
            (h, w, 4)
        ).copy()
        return out, float(resp.get("elapsedMs", wall_ms)), wall_ms

    def close(self):
        if self.proc is not None:
            try:
                if self.proc.stdin:
                    self.proc.stdin.close()
                self.proc.terminate()
                self.proc.wait(timeout=8)
            except Exception:
                try:
                    self.proc.kill()
                except Exception:
                    pass
            self.proc = None


def luma709(rgb: np.ndarray) -> np.ndarray:
    f = rgb.astype(np.float32, copy=False)
    return 0.2126 * f[..., 0] + 0.7152 * f[..., 1] + 0.0722 * f[..., 2]


def laplacian_variance(gray: np.ndarray, mask: np.ndarray) -> float:
    lap = (
        -4.0 * gray[1:-1, 1:-1]
        + gray[:-2, 1:-1]
        + gray[2:, 1:-1]
        + gray[1:-1, :-2]
        + gray[1:-1, 2:]
    )
    m = mask[1:-1, 1:-1]
    return float(np.var(lap[m])) if np.any(m) else 0.0


def load_font(size: int):
    for name in ("arialbd.ttf", "DejaVuSans-Bold.ttf", "arial.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except Exception:
            continue
    return ImageFont.load_default()


def make_cikr_rgba_fixture(material: str, size: int = 512, variant: int = 0) -> np.ndarray:
    """Generate realistic CIKR anodized/metallic hardware RGBA fixture with silkscreen & knurling."""
    arr = np.zeros((size, size, 4), dtype=np.uint8)
    yy, xx = np.mgrid[0:size, 0:size]
    cx, cy = size * 0.5, size * 0.5

    if variant % 3 == 0:
        # Machined piston cylinder + flange + domed cap
        in_body = (np.abs(xx - cx) <= size * 0.19) & (np.abs(yy - cy) <= size * 0.35)
        in_flange = (
            (np.abs(xx - cx) <= size * 0.26)
            & (yy >= cy + size * 0.23)
            & (yy <= cy + size * 0.35)
        )
        in_cap = (
            (xx - cx) ** 2 / (size * 0.19) ** 2
            + (yy - (cy - size * 0.35)) ** 2 / (size * 0.06) ** 2
        ) <= 1.0
        mask = in_body | in_flange | in_cap
    elif variant % 3 == 1:
        # Tactical CNC handguard rail with picatinny slots
        in_rail = (np.abs(xx - cx) <= size * 0.35) & (np.abs(yy - cy) <= size * 0.16)
        slot_y = (yy < cy - size * 0.11) & (((xx - int(cx)) // max(12, size // 28)) % 2 == 0)
        in_mount = (np.abs(xx - (cx - size * 0.22)) <= size * 0.10) & (
            np.abs(yy - cy) <= size * 0.22
        )
        mask = (in_rail & (~slot_y)) | in_mount
    else:
        # Machined gearbox housing + detached O-ring accessory
        in_box = (np.abs(xx - (cx - size * 0.05)) <= size * 0.22) & (
            np.abs(yy - cy) <= size * 0.26
        )
        in_neck = (
            (xx >= cx + size * 0.12)
            & (xx <= cx + size * 0.32)
            & (np.abs(yy - (cy - size * 0.06)) <= size * 0.11)
        )
        d_ring = np.hypot(xx - (cx + size * 0.24), yy - (cy + size * 0.20))
        in_oring = (d_ring >= size * 0.055) & (d_ring <= size * 0.085)
        mask = in_box | in_neck | in_oring

    u = np.clip((xx - cx) / (size * 0.26), -1.0, 1.0)
    cyl = 0.88 + 0.16 * np.sqrt(np.clip(1.0 - u * u, 0, 1)) - 0.07 * u
    ribs = (
        (yy > cy + size * 0.04)
        & (yy < cy + size * 0.20)
        & ((yy // max(6, size // 64)) % 2 == 0)
    ).astype(np.float32) * (-0.10)
    knurl = (
        (((xx + yy) % 6 == 0) | ((xx - yy) % 6 == 0)).astype(np.float32)
        * 0.05
        * ((yy > cy - size * 0.05) & (yy < cy + size * 0.05))
    )
    shade = cyl + ribs + knurl

    if material == "black":
        base = np.array([44.0, 46.0, 50.0])
        text_col = (242, 244, 248, 255)
    elif material == "silver":
        base = np.array([186.0, 190.0, 196.0])
        text_col = (48, 52, 58, 255)
    else:  # fde
        base = np.array([176.0, 148.0, 110.0])
        text_col = (44, 38, 30, 255)

    rgb = np.clip(base[None, None, :] * shade[:, :, None], 0, 255).astype(np.uint8)
    arr[mask, :3] = rgb[mask]
    arr[mask, 3] = 255

    img = Image.fromarray(arr, mode="RGBA")
    draw = ImageDraw.Draw(img)
    font = load_font(int(size * 0.082))
    tx = int(cx - size * 0.11)
    ty = int(cy - size * 0.21) if variant % 3 != 1 else int(cy - size * 0.045)
    draw.text((tx, ty), "CIKR", fill=text_col, font=font)
    return np.asarray(img, dtype=np.uint8)


def make_white_backdrop_photo(rgba: np.ndarray, bg_val: int = 248, blur_px: float = 0.8) -> np.ndarray:
    """Composite hardware onto realistic studio white sweep with subtle lens PSF."""
    h, w, _ = rgba.shape
    a_img = Image.fromarray(rgba[:, :, 3], mode="L")
    if blur_px > 0:
        a_img = a_img.filter(ImageFilter.GaussianBlur(radius=blur_px))
    a = np.asarray(a_img, dtype=np.float32) / 255.0
    bg = np.full((h, w, 3), bg_val, dtype=np.float32)
    rgb = rgba[:, :, :3].astype(np.float32) * a[:, :, None] + bg * (1.0 - a[:, :, None])
    out = np.empty((h, w, 4), dtype=np.uint8)
    out[:, :, :3] = np.clip(np.rint(rgb), 0, 255).astype(np.uint8)
    out[:, :, 3] = 255
    return out


def make_real_template_crop_photo(template_path: Path, box, out_size: int = 512) -> np.ndarray:
    """Crop real CIKR product render region from shipped style-template reference JPEG."""
    im = Image.open(template_path).convert("RGB")
    crop = im.crop(box)
    # Pad onto uniform studio backdrop matching crop corners so BEN2 segments cleanly
    c_arr = np.asarray(crop, dtype=np.uint8)
    corner = np.median(
        np.stack([c_arr[4, 4], c_arr[4, -5], c_arr[-5, 4], c_arr[-5, -5]], axis=0), axis=0
    ).astype(np.uint8)
    canvas = Image.new("RGB", (out_size, out_size), tuple(int(v) for v in corner))
    scale = min((out_size * 0.78) / crop.width, (out_size * 0.78) / crop.height)
    nw, nh = max(64, int(round(crop.width * scale))), max(64, int(round(crop.height * scale)))
    resized = crop.resize((nw, nh), Image.Resampling.LANCZOS)
    canvas.paste(resized, ((out_size - nw) // 2, (out_size - nh) // 2))
    out = np.empty((out_size, out_size, 4), dtype=np.uint8)
    out[:, :, :3] = np.asarray(canvas, dtype=np.uint8)
    out[:, :, 3] = 255
    return out


def run_ben2_cutout(sess, rgba: np.ndarray):
    in_meta = sess.get_inputs()[0]
    in_name = in_meta.name
    shape = in_meta.shape
    ih = int(shape[2]) if len(shape) == 4 and isinstance(shape[2], int) and shape[2] >= 128 else 1024
    iw = int(shape[3]) if len(shape) == 4 and isinstance(shape[3], int) and shape[3] >= 128 else 1024
    out_name = sess.get_outputs()[0].name
    h, w, _ = rgba.shape

    t0 = time.perf_counter()
    rgb_img = Image.fromarray(rgba[:, :, :3], mode="RGB").resize(
        (iw, ih), Image.Resampling.BILINEAR
    )
    arr = np.asarray(rgb_img, dtype=np.float32) / 255.0
    mean = np.array(IMAGENET_MEAN, dtype=np.float32).reshape((1, 1, 3))
    std = np.array(IMAGENET_STD, dtype=np.float32).reshape((1, 1, 3))
    inp = np.transpose((arr - mean) / std, (2, 0, 1))[None, ...].astype(np.float32, copy=False)
    out = sess.run([out_name], {in_name: inp})[0]
    matte = np.squeeze(out).astype(np.float32, copy=False)
    if matte.ndim == 3:
        matte = matte[0]
    lo, hi = float(np.nanmin(matte)), float(np.nanmax(matte))
    if lo < -0.15 or hi > 1.15:
        matte = 1.0 / (1.0 + np.exp(-np.clip(matte, -20.0, 20.0)))
        lo, hi = float(np.nanmin(matte)), float(np.nanmax(matte))
    if hi - lo > 1e-4 and (lo > 0.02 or hi < 0.98):
        matte = (matte - lo) / (hi - lo)
    alpha_small = np.clip(np.rint(matte * 255.0), 0, 255).astype(np.uint8)
    alpha_full = np.asarray(
        Image.fromarray(alpha_small, mode="L").resize((w, h), Image.Resampling.BILINEAR),
        dtype=np.uint8,
    )
    alpha_raw = alpha_full
    alpha_clean = sanitize_cutout_alpha(alpha_full)
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    res = rgba.copy()
    res[:, :, 3] = alpha_clean
    return res, elapsed_ms, alpha_raw


def run_esrgan_4x_to_2x(sess, rgba: np.ndarray, target_scale: int = 2):
    in_name = sess.get_inputs()[0].name
    out_name = sess.get_outputs()[0].name
    h, w, _ = rgba.shape

    t0 = time.perf_counter()
    rgb = rgba[:, :, :3].astype(np.float32) / 255.0
    alpha = rgba[:, :, 3]
    pw = ((w + 3) // 4) * 4
    ph = ((h + 3) // 4) * 4
    if pw != w or ph != h:
        rgb = np.pad(rgb, ((0, ph - h), (0, pw - w), (0, 0)), mode="edge")
    inp = np.transpose(rgb, (2, 0, 1))[None, ...].astype(np.float32)
    out = sess.run([out_name], {in_name: inp})[0]
    pred = np.squeeze(out).astype(np.float32)
    if pred.ndim == 3 and pred.shape[0] == 3:
        pred = np.transpose(pred, (1, 2, 0))
    model_scale = max(1, int(round(pred.shape[0] / ph)))
    pred = np.clip(pred[: h * model_scale, : w * model_scale, :], 0.0, 1.0)
    out_w, out_h = w * target_scale, h * target_scale
    if model_scale == 4 and target_scale == 2:
        pred = pred.reshape(out_h, 2, out_w, 2, 3).mean(axis=(1, 3))
    rgb_out = np.clip(np.rint(pred * 255.0), 0, 255).astype(np.uint8)
    alpha_out = np.asarray(
        Image.fromarray(alpha, mode="L").resize((out_w, out_h), Image.Resampling.BILINEAR),
        dtype=np.uint8,
    )
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    res = np.empty((out_h, out_w, 4), dtype=np.uint8)
    res[:, :, :3] = rgb_out
    res[:, :, 3] = alpha_out
    return res, elapsed_ms


class NodeDefringeClient:
    """Persistent Node subprocess invoking the actual shipped defringe.js applyDefringe()."""

    def __init__(self, workdir: Path):
        js = (
            "import readline from 'node:readline';"
            "import { applyDefringe } from './defringe.js';"
            "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });"
            "process.stdout.write(JSON.stringify({ ready: true }) + '\\n');"
            "for await (const line of rl) {"
            "  if (!line.trim()) continue;"
            "  const req = JSON.parse(line);"
            "  const raw = Buffer.from(req.rgbaBase64, 'base64');"
            "  const rgba = new Uint8ClampedArray(raw.buffer, raw.byteOffset, raw.byteLength);"
            "  const t0 = performance.now();"
            "  applyDefringe(rgba, req.width, req.height, req.strength);"
            "  const ms = performance.now() - t0;"
            "  process.stdout.write(JSON.stringify({ ok: true, ms, rgbaBase64: Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength).toString('base64') }) + '\\n');"
            "}"
        )
        self.proc = subprocess.Popen(
            ["node", "--input-type=module", "-e", js],
            cwd=str(workdir),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
        )
        ready = self.proc.stdout.readline()
        if not ready or '"ready":true' not in ready.replace(" ", ""):
            raise RuntimeError(f"NodeDefringeClient failed to start: {ready!r}")

    def defringe(self, rgba: np.ndarray, strength: float):
        h, w, _ = rgba.shape
        req = {
            "width": int(w),
            "height": int(h),
            "strength": float(strength),
            "rgbaBase64": base64.b64encode(rgba.tobytes()).decode("ascii"),
        }
        self.proc.stdin.write(json.dumps(req) + "\n")
        self.proc.stdin.flush()
        resp = json.loads(self.proc.stdout.readline())
        out = np.frombuffer(base64.b64decode(resp["rgbaBase64"]), dtype=np.uint8).reshape((h, w, 4)).copy()
        return out, float(resp.get("ms", 0.0))

    def close(self):
        if self.proc and self.proc.poll() is None:
            try:
                self.proc.stdin.close()
                self.proc.wait(timeout=5)
            except Exception:
                self.proc.kill()


def composite_over(rgba: np.ndarray, bg_rgb) -> np.ndarray:
    a = rgba[:, :, 3:4].astype(np.float32) / 255.0
    bg = np.array(bg_rgb, dtype=np.float32).reshape((1, 1, 3))
    out = rgba[:, :, :3].astype(np.float32) * a + bg * (1.0 - a)
    return np.clip(np.rint(out), 0, 255).astype(np.uint8)


def measure_dark_backdrop_halo(rgba: np.ndarray, dark_bg=(37, 50, 64)):
    """Measure outer-silhouette dark-backdrop fringe halo (within 4px of a==0 background).
    Returns (p95_excess_over_bg, p95_excess_over_clean_aa) so interior white silkscreen
    alpha-dips are excluded from outer silhouette halo measurements."""
    a = rgba[:, :, 3]
    bg0 = a == 0
    if not np.any(bg0):
        return 0.0, 0.0
    bg_dil = bg0
    for _ in range(4):
        bg_dil = (
            np.asarray(
                Image.fromarray((bg_dil * 255).astype(np.uint8), mode="L").filter(
                    ImageFilter.MaxFilter(3)
                )
            )
            > 128
        )
    fringe = (a > 8) & (a < 235) & bg_dil
    if not np.any(fringe):
        return 0.0, 0.0
    comp = composite_over(rgba, dark_bg)
    comp_l = luma709(comp)
    bg_l = 0.2126 * dark_bg[0] + 0.7152 * dark_bg[1] + 0.0722 * dark_bg[2]
    opaque = a >= 235
    fg_med_l = float(np.median(luma709(rgba[:, :, :3])[opaque])) if np.any(opaque) else bg_l
    af = a[fringe].astype(np.float32) / 255.0
    expected_l = af * fg_med_l + (1.0 - af) * bg_l
    excess_over_bg = float(np.percentile(comp_l[fringe] - bg_l, 95))
    excess_over_clean = float(np.percentile(comp_l[fringe] - expected_l, 95))
    return excess_over_bg, excess_over_clean


def check_amazon_white_compliance(rgba: np.ndarray, border_px: int = 16) -> bool:
    """Verify outer border on Amazon #FFFFFF canvas is 100% pure white (255,255,255)."""
    comp = composite_over(rgba, (255, 255, 255))
    h, w, _ = comp.shape
    b = min(border_px, h // 8, w // 8)
    top = comp[:b, :, :]
    bot = comp[-b:, :, :]
    left = comp[:, :b, :]
    right = comp[:, -b:, :]
    return bool(
        np.all(top == 255)
        and np.all(bot == 255)
        and np.all(left == 255)
        and np.all(right == 255)
    )


def summarize_ms(vals):
    arr = np.array(vals, dtype=np.float64)
    return {
        "min_ms": round(float(np.min(arr)), 1),
        "median_ms": round(float(np.median(arr)), 1),
        "p95_ms": round(float(np.percentile(arr, 95)), 1),
        "mean_ms": round(float(np.mean(arr)), 1),
        "total_s": round(float(np.sum(arr) / 1000.0), 2),
    }


def main():
    parser = argparse.ArgumentParser(description="CIKR E2E GPU Quality & 20-Image Stress Benchmark")
    parser.add_argument("--models-dir", default=r"E:\codexproj\Pic\models")
    parser.add_argument("--output-dir", default=r"E:\codexproj\Pic\output")
    parser.add_argument("--iclight-python", default="")
    args = parser.parse_args()

    models_dir = Path(args.models_dir).resolve()
    output_dir = Path(args.output_dir).resolve()
    output_dir.mkdir(parents=True, exist_ok=True)
    worker_script = Path(__file__).resolve().parent / "iclight-worker.py"

    vram_before = query_vram_mb()
    print(f"[bench] Baseline VRAM before loading models: {vram_before} MB", flush=True)

    iclight_py = find_iclight_python(args.iclight_python)
    print(f"[bench] IC-Light CUDA Python: {iclight_py}", flush=True)
    ic_client = ICLightClient(iclight_py, worker_script, models_dir / "ic-light")

    # =========================================================================
    # PART A: Physical Relighting Quantitative Audit (3 materials x 3 presets)
    # =========================================================================
    print("\n=== PART A: PHYSICAL RELIGHTING QUANTITATIVE AUDIT (3x3 = 9 RUNS) ===", flush=True)
    part_a_results = []
    part_a_tiles = []
    materials = ["black", "silver", "fde"]
    presets = ["studio-soft", "dark-rim", "metallic"]

    for mat in materials:
        src = make_cikr_rgba_fixture(mat, size=512, variant=0)
        mask = src[:, :, 3] > 216
        y0 = luma709(src[:, :, :3])
        l0_med = float(np.median(y0[mask]))
        l0_p95 = float(np.percentile(y0[mask], 95))
        rgb0_med = np.median(src[:, :, :3][mask], axis=0)
        lv0 = laplacian_variance(y0, mask)
        a_bool = src[:, :, 3] > 128
        a_erode = (
            np.asarray(
                Image.fromarray((a_bool * 255).astype(np.uint8)).filter(ImageFilter.MinFilter(11))
            )
            > 128
        )
        border_tl = a_bool & (~a_erode)
        border_tl[256:, :] = False
        border_tl[:, 256:] = False
        l0_rim = float(np.percentile(y0[border_tl], 90)) if np.any(border_tl) else l0_p95

        for preset in presets:
            env = [232, 236, 242] if preset == "studio-soft" else [32, 36, 44]
            out, worker_ms, wall_ms = ic_client.relight(
                src,
                preset=preset,
                strength=45,
                angle=-42.0,
                rim=52,
                wrap=22,
                env_color=env,
            )
            y1 = luma709(out[:, :, :3])
            l1_med = float(np.median(y1[mask]))
            l1_p95 = float(np.percentile(y1[mask], 95))
            l1_rim = float(np.percentile(y1[border_tl], 90)) if np.any(border_tl) else l1_p95
            dl_pct = (l1_med - l0_med) / max(l0_med, 1.0) * 100.0
            tl_m = mask.copy()
            tl_m[256:, :] = False
            tl_m[:, 256:] = False
            br_m = mask.copy()
            br_m[:256, :] = False
            br_m[:, :256] = False
            dir_contrast = float(np.median(y1[tl_m]) - np.median(y1[br_m]))
            rgb1_med = np.median(out[:, :, :3][mask], axis=0)
            tint0 = np.array([rgb0_med[0] - l0_med, rgb0_med[2] - l0_med])
            tint1 = np.array([rgb1_med[0] - l1_med, rgb1_med[2] - l1_med])
            chroma_drift = float(np.linalg.norm(tint1 - tint0))
            sharp_ratio = laplacian_variance(y1, mask) / max(lv0, 1e-6)
            diff_alpha = int(np.count_nonzero(out[:, :, 3] != src[:, :, 3]))

            row = {
                "material": mat,
                "preset": preset,
                "L_orig_med": round(l0_med, 1),
                "L_out_med": round(l1_med, 1),
                "dL_pct": round(dl_pct, 1),
                "TL_minus_BR": round(dir_contrast, 1),
                "P95_lift": round(l1_p95 - l0_p95, 1),
                "rim90_lift": round(l1_rim - l0_rim, 1),
                "chroma_drift": round(chroma_drift, 1),
                "sharp_ratio": round(sharp_ratio, 2),
                "diff_alpha_pixels": diff_alpha,
                "worker_ms": round(worker_ms, 1),
            }
            part_a_results.append(row)
            print(
                f"  {mat:6s} | {preset:11s} | L: {l0_med:5.1f}->{l1_med:5.1f} ({dl_pct:+5.1f}%) "
                f"| TL-BR={dir_contrast:+5.1f} | P95+{l1_p95-l0_p95:4.1f} rim+{l1_rim-l0_rim:4.1f} "
                f"| dChroma={chroma_drift:4.1f} | sharp={sharp_ratio:.2f} | diffA={diff_alpha} | {worker_ms:.0f}ms",
                flush=True,
            )
            if preset == "dark-rim":
                part_a_tiles.append((f"PartA {mat.upper()} dark-rim ({dl_pct:+.1f}%)", composite_over(out, env)))

    # =========================================================================
    # PART B: Full Cutout + Upscale + Relight 20-Image Consecutive Stress Test
    # =========================================================================
    print("\n=== PART B: 20-IMAGE CONSECUTIVE E2E GPU STRESS TEST ===", flush=True)
    opts = ort.SessionOptions()
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    opts.log_severity_level = 3
    cuda_providers = [
        (
            "CUDAExecutionProvider",
            {
                "arena_extend_strategy": "kSameAsRequested",
                "cudnn_conv_algo_search": "HEURISTIC",
            },
        ),
        "CPUExecutionProvider",
    ]
    ben2_sess = ort.InferenceSession(
        str(models_dir / "ben2-fp16.onnx"), sess_options=opts, providers=cuda_providers
    )
    esr_sess = ort.InferenceSession(
        str(models_dir / "realesr-general-x4v3.onnx"), sess_options=opts, providers=cuda_providers
    )
    print(
        f"[bench] ORT Providers: BEN2={ben2_sess.get_providers()[0]}, Real-ESRGAN={esr_sess.get_providers()[0]}",
        flush=True,
    )

    tpl_a_path = output_dir / "style-templates" / "template-A-info-1024.jpg"
    tpl_b_path = output_dir / "style-templates" / "template-B-visual-1024.jpg"

    # Build 20 realistic diverse 512px inputs -> BEN2 cutout -> Real-ESRGAN 4x->2x (1024px) -> IC-Light 1024px
    batch_inputs = []
    if tpl_a_path.is_file():
        batch_inputs.append(("real-tplA-crop", "black", make_real_template_crop_photo(tpl_a_path, (120, 480, 900, 980), 512)))
    if tpl_b_path.is_file():
        batch_inputs.append(("real-tplB-crop", "black", make_real_template_crop_photo(tpl_b_path, (280, 260, 960, 960), 512)))
    idx_gen = 0
    while len(batch_inputs) < 20:
        mat = materials[idx_gen % 3]
        rgba_fg = make_cikr_rgba_fixture(mat, size=512, variant=idx_gen)
        photo = make_white_backdrop_photo(rgba_fg, bg_val=248 - (idx_gen % 3) * 4, blur_px=0.9)
        batch_inputs.append((f"cikr-{mat}-v{idx_gen:02d}", mat, photo))
        idx_gen += 1

    defringe_client = NodeDefringeClient(Path(__file__).resolve().parent.parent)

    cutout_ms_list = []
    upscale_ms_list = []
    defringe_ms_list = []
    relight_ms_list = []
    e2e_ms_list = []
    halo_raw_clean_list = []
    halo_df_clean_list = []
    black_halo_raw_bg_list = []
    black_halo_df_bg_list = []
    silkscreen_raw_min_a = []
    silkscreen_clean_min_a = []
    amazon_white_ok = 0
    alpha_exact_ok = 0
    vram_readings = {"before": vram_before}
    part_b_tiles = []

    t_batch_start = time.perf_counter()
    for i, (label, mat, photo) in enumerate(batch_inputs, start=1):
        t_img = time.perf_counter()
        # Match exact production main.js pipeline order:
        # 1. Real-ESRGAN 4x->2x (512 -> 1024px)
        up_photo, t_up = run_esrgan_4x_to_2x(esr_sess, photo, target_scale=2)
        assert up_photo.shape == (1024, 1024, 4)

        # 2. BEN2 FP16 native 1024px cutout + shipped sanitize_cutout_alpha()
        cut_rgba, t_cut, alpha_raw = run_ben2_cutout(ben2_sess, up_photo)
        if label.startswith("cikr-black"):
            # Measure interior bright white CIKR silkscreen alpha before vs after sanitizer
            core_fg = (alpha_raw >= 150)
            y_up = luma709(up_photo[:, :, :3])
            # Center band of cylinder excluding outer edges where white studio backdrop sits
            inner_box = np.zeros((1024, 1024), dtype=bool)
            inner_box[320:700, 320:704] = True
            bright_silk = inner_box & core_fg & (y_up > 140.0)
            if np.any(bright_silk):
                silkscreen_raw_min_a.append(int(np.min(alpha_raw[bright_silk])))
                silkscreen_clean_min_a.append(int(np.min(cut_rgba[:, :, 3][bright_silk])))

        # 3. Actual shipped defringe.js unmixing (Template B calibrated strength=0.68)
        halo_raw_bg, halo_raw_clean = measure_dark_backdrop_halo(cut_rgba, (37, 50, 64))
        df_rgba, t_df = defringe_client.defringe(cut_rgba, strength=0.68)
        halo_df_bg, halo_df_clean = measure_dark_backdrop_halo(df_rgba, (37, 50, 64))

        # 4. IC-Light SD1.5 FP16 1024px physical relighting
        preset = presets[i % 3]
        env = [232, 236, 242] if preset == "studio-soft" else [37, 50, 64]
        relit_rgba, t_rel_w, t_rel_wall = ic_client.relight(
            df_rgba,
            preset=preset,
            strength=38 if preset == "dark-rim" else (24 if preset == "studio-soft" else 46),
            angle=-42.0,
            rim=52 if preset != "studio-soft" else 16,
            wrap=20,
            env_color=env,
            seed=1000 + i,
        )
        t_e2e = (time.perf_counter() - t_img) * 1000.0

        diff_a = int(np.count_nonzero(relit_rgba[:, :, 3] != df_rgba[:, :, 3]))
        if diff_a == 0:
            alpha_exact_ok += 1

        halo_raw_clean_list.append(halo_raw_clean)
        halo_df_clean_list.append(halo_df_clean)
        if mat == "black":
            black_halo_raw_bg_list.append(halo_raw_bg)
            black_halo_df_bg_list.append(halo_df_bg)

        if check_amazon_white_compliance(relit_rgba, border_px=16):
            amazon_white_ok += 1

        cutout_ms_list.append(t_cut)
        upscale_ms_list.append(t_up)
        defringe_ms_list.append(t_df)
        relight_ms_list.append(t_rel_wall)
        e2e_ms_list.append(t_e2e)

        if i in (1, 10, 20):
            vram_readings[f"img_{i}"] = query_vram_mb()

        print(
            f"  [{i:02d}/20] {label:16s} | {preset:11s} | up={t_up:5.1f}ms cut={t_cut:5.1f}ms df={t_df:4.1f}ms "
            f"rel={t_rel_wall:6.1f}ms e2e={t_e2e:6.1f}ms | haloExcess:{halo_raw_clean:+5.1f}->{halo_df_clean:+5.1f} | dA={diff_a}",
            flush=True,
        )

        if i in (1, 3, 4, 5):
            bg_show = (37, 50, 64) if preset != "studio-soft" else (235, 238, 243)
            part_b_tiles.append((f"#{i:02d} {label} ({preset})", composite_over(relit_rgba, bg_show)))
        if i == 3:
            part_b_tiles.append(("Amazon #FFFFFF 1024px", composite_over(relit_rgba, (255, 255, 255))))

    total_batch_s = time.perf_counter() - t_batch_start

    # Clean shutdown and VRAM release verification
    defringe_client.close()
    ic_client.close()
    del ben2_sess, esr_sess
    gc.collect()
    time.sleep(1.5)
    vram_readings["after_shutdown"] = query_vram_mb()

    # Build visual summary audit strip
    all_tiles = part_a_tiles + part_b_tiles[:5]
    tile_sz = 320
    hdr_h = 30
    cols = 4
    rows = int(math.ceil(len(all_tiles) / cols))
    strip = Image.new("RGB", (cols * tile_sz, rows * (tile_sz + hdr_h)), (20, 24, 31))
    draw = ImageDraw.Draw(strip)
    font = load_font(14)
    for idx, (title, arr_rgb) in enumerate(all_tiles):
        r, c = divmod(idx, cols)
        x0, y0 = c * tile_sz, r * (tile_sz + hdr_h)
        im_t = Image.fromarray(arr_rgb, mode="RGB").resize((tile_sz, tile_sz), Image.Resampling.LANCZOS)
        strip.paste(im_t, (x0, y0 + hdr_h))
        draw.text((x0 + 8, y0 + 7), title, fill=(238, 242, 248), font=font)
    audit_img_path = output_dir / "cikr-e2e-audit.png"
    strip.save(audit_img_path)

    summary = {
        "part_a": part_a_results,
        "part_b": {
            "images": len(batch_inputs),
            "total_batch_s": round(total_batch_s, 2),
            "throughput_img_per_min": round(len(batch_inputs) / (total_batch_s / 60.0), 1),
            "upscale_realesrgan_4x2x": summarize_ms(upscale_ms_list),
            "cutout_ben2_fp16": summarize_ms(cutout_ms_list),
            "defringe_js": summarize_ms(defringe_ms_list),
            "relight_iclight_fp16": summarize_ms(relight_ms_list),
            "e2e_per_image": summarize_ms(e2e_ms_list),
            "vram_mb": vram_readings,
            "vram_drift_img1_to_img20_mb": (
                vram_readings["img_20"] - vram_readings["img_1"]
                if vram_readings.get("img_1", -1) >= 0 and vram_readings.get("img_20", -1) >= 0
                else None
            ),
            "halo_excess_raw_p95_med": round(float(np.median(halo_raw_clean_list)), 1),
            "halo_excess_defringed_p95_med": round(float(np.median(halo_df_clean_list)), 1),
            "halo_excess_defringed_p95_max": round(float(np.max(halo_df_clean_list)), 1),
            "black_halo_raw_p95_med": round(float(np.median(black_halo_raw_bg_list)), 1),
            "black_halo_defringed_p95_med": round(float(np.median(black_halo_df_bg_list)), 1),
            "amazon_pure_white_pass": f"{amazon_white_ok}/{len(batch_inputs)}",
            "alpha_bit_exact_pass": f"{alpha_exact_ok}/{len(batch_inputs)}",
            "black_cikr_silkscreen_min_alpha_raw": min(silkscreen_raw_min_a) if silkscreen_raw_min_a else None,
            "black_cikr_silkscreen_min_alpha_sanitized": min(silkscreen_clean_min_a) if silkscreen_clean_min_a else None,
            "audit_strip": str(audit_img_path),
        },
    }
    print("\n=== SUMMARY JSON ===")
    print(json.dumps(summary, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
