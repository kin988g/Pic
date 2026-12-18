#!/usr/bin/env python3
"""
Official Big-LaMa (advimman/lama, Apache-2.0) PyTorch CUDA Worker.

Runs as a persistent JSON-lines child process managed by `scripts/gpu-sidecar.py`,
or standalone via stdio:
  python scripts/lama-worker.py --model models/big-lama.pt

Protocol (JSON-lines over stdin/stdout):
  -> {"cmd": "ping"}
  <- {"ok": true, "device": "cuda:0", "model": "big-lama"}

  -> {"cmd": "inpaint", "image_b64": "...", "mask_b64": "...", "max_side": 1024, "feather": 3}
     (Supports encoded PNG/JPEG bytes OR raw RGBA/mask bytes when width & height are provided.)
  <- {"ok": true, "image_b64": "...", "provider": "PyTorch-CUDA-BigLaMa",
      "model": "big-lama", "time_ms": 118, "infer_size": [1024, 1024]}

  -> {"cmd": "quit"}
  <- {"ok": true}
"""

import argparse
import base64
import io
import json
import os
import sys
import time
from pathlib import Path


def register_windows_cuda_dlls():
    """Add pip-installed nvidia CUDA/cuDNN DLL folders on Windows before importing torch."""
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
from PIL import Image, ImageFilter
import torch


def resolve_model_path(raw_path: str) -> Path:
    p = Path(raw_path).resolve()
    if p.is_dir():
        candidate = p / "big-lama.pt"
        if candidate.is_file():
            return candidate
        for item in sorted(p.glob("*lama*.pt")):
            if item.is_file():
                return item
    return p


def _normalize_mask_array(mask_u8: np.ndarray) -> tuple[np.ndarray, bool]:
    """
    Convert uint8 mask (either 0/1 binary or 0..255 binary/soft) to float32 in [0, 1].
    Returns (mask_f, has_soft_edges).
    """
    max_val = int(mask_u8.max()) if mask_u8.size else 0
    if max_val == 0:
        return np.zeros_like(mask_u8, dtype=np.float32), False
    if max_val <= 1:
        return mask_u8.astype(np.float32), False
    has_soft = bool(np.any((mask_u8 > 0) & (mask_u8 < 255)))
    return mask_u8.astype(np.float32) / 255.0, has_soft


def _decode_inputs(req: dict) -> tuple[np.ndarray, np.ndarray, bool]:
    """
    Decode RGBA (H, W, 4) uint8 and mask (H, W) uint8.
    Returns (rgba_arr, mask_arr, is_raw_format).
    """
    img_b64 = req.get("image_b64") or req.get("rgbaBase64") or ""
    mask_b64 = req.get("mask_b64") or req.get("maskBase64") or ""
    if not img_b64 or not mask_b64:
        raise ValueError("Missing image_b64 or mask_b64")

    img_bytes = base64.b64decode(img_b64)
    mask_bytes = base64.b64decode(mask_b64)

    width = int(req.get("width") or 0)
    height = int(req.get("height") or 0)
    if (
        width > 0
        and height > 0
        and len(img_bytes) == width * height * 4
        and len(mask_bytes) == width * height
    ):
        rgba = np.frombuffer(img_bytes, dtype=np.uint8).reshape((height, width, 4)).copy()
        mask = np.frombuffer(mask_bytes, dtype=np.uint8).reshape((height, width)).copy()
        return rgba, mask, True

    img_pil = Image.open(io.BytesIO(img_bytes)).convert("RGBA")
    mask_pil = Image.open(io.BytesIO(mask_bytes)).convert("L")
    if mask_pil.size != img_pil.size:
        mask_pil = mask_pil.resize(img_pil.size, Image.Resampling.NEAREST)
    rgba = np.asarray(img_pil, dtype=np.uint8).copy()
    mask = np.asarray(mask_pil, dtype=np.uint8).copy()
    return rgba, mask, False


def _encode_output(rgba: np.ndarray, is_raw_format: bool) -> str:
    if is_raw_format:
        return base64.b64encode(rgba.tobytes()).decode("ascii")
    buf = io.BytesIO()
    Image.fromarray(rgba, mode="RGBA").save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


class BigLaMaEngine:
    def __init__(self, model_path: Path):
        self.model_path = model_path
        if not self.model_path.is_file():
            raise FileNotFoundError(f"Missing Big-LaMa model: {self.model_path}")

        self.use_cuda = torch.cuda.is_available()
        self.device = torch.device("cuda:0" if self.use_cuda else "cpu")
        self.provider = (
            "PyTorch-CUDA-BigLaMa" if self.use_cuda else "PyTorch-CPU-BigLaMa"
        )

        t0 = time.perf_counter()
        self.model = torch.jit.load(str(self.model_path), map_location=self.device)
        self.model.eval()
        if self.use_cuda:
            # Trigger TorchScript JIT graph fusion once on a tiny 128x128 tensor
            # so the first real request does not incur a multi-second compile stall.
            with torch.inference_mode():
                dummy_img = torch.zeros(1, 3, 128, 128, device=self.device)
                dummy_msk = torch.zeros(1, 1, 128, 128, device=self.device)
                self.model(dummy_img, dummy_msk)
                self.model(dummy_img, dummy_msk)
                torch.cuda.synchronize()
        elapsed = int((time.perf_counter() - t0) * 1000)
        gpu_desc = (
            torch.cuda.get_device_name(0) if self.use_cuda else "CPU"
        )
        print(
            f"[lama-worker] Loaded {self.model_path.name} on {self.device} "
            f"({gpu_desc}) in {elapsed}ms",
            file=sys.stderr,
            flush=True,
        )

    @torch.inference_mode()
    def inpaint(
        self,
        rgba: np.ndarray,
        mask_u8: np.ndarray,
        max_side: int = 1024,
        feather: int = 3,
    ) -> tuple[np.ndarray, list[int], float]:
        if rgba.ndim != 3 or rgba.shape[2] != 4:
            raise ValueError(f"Expected RGBA (H, W, 4), got {rgba.shape}")
        orig_h, orig_w = rgba.shape[:2]
        if mask_u8.shape != (orig_h, orig_w):
            raise ValueError(
                f"Mask shape {mask_u8.shape} does not match image {(orig_h, orig_w)}"
            )

        mask_f, has_soft_edges = _normalize_mask_array(mask_u8)
        if not np.any(mask_f > 0.0):
            return rgba.copy(), [orig_w, orig_h], 0.0

        cap_side = max(64, min(1280, int(max_side or 1024)))
        feather_px = max(0, min(16, int(feather if feather is not None else 3)))

        orig_rgb = rgba[:, :, :3]
        orig_alpha = rgba[:, :, 3]

        # Preserve native resolution up to max_side; downscale cleanly with Lanczos only when larger
        longest = max(orig_w, orig_h)
        if longest > cap_side:
            scale = cap_side / float(longest)
            work_w = max(8, int(round(orig_w * scale)))
            work_h = max(8, int(round(orig_h * scale)))
            work_rgb = np.asarray(
                Image.fromarray(orig_rgb, mode="RGB").resize(
                    (work_w, work_h), Image.Resampling.LANCZOS
                ),
                dtype=np.uint8,
            )
            mask_pil = Image.fromarray(
                np.clip(np.rint(mask_f * 255.0), 0, 255).astype(np.uint8), mode="L"
            )
            work_mask_f = (
                np.asarray(
                    mask_pil.resize((work_w, work_h), Image.Resampling.BILINEAR),
                    dtype=np.float32,
                )
                / 255.0
            )
            work_mask_bin = (work_mask_f > 0.25).astype(np.float32)
        else:
            work_w, work_h = orig_w, orig_h
            work_rgb = orig_rgb
            work_mask_bin = (mask_f > 0.5).astype(np.float32)
            # If caller provided a faint soft mask with no pixels > 0.5, still inpaint mask > 0
            if not np.any(work_mask_bin > 0.5):
                work_mask_bin = (mask_f > 0.0).astype(np.float32)

        # Reflect-pad to next multiple of 8 required by Big-LaMa FFC
        pad_h = (8 - work_h % 8) % 8
        pad_w = (8 - work_w % 8) % 8
        h_pad = work_h + pad_h
        w_pad = work_w + pad_w

        if pad_h > 0 or pad_w > 0:
            can_reflect = (
                work_h > pad_h and work_w > pad_w and work_h > 1 and work_w > 1
            )
            pad_mode = "reflect" if can_reflect else "edge"
            rgb_pad = np.pad(
                work_rgb,
                ((0, pad_h), (0, pad_w), (0, 0)),
                mode=pad_mode,
            )
            mask_pad = np.pad(
                work_mask_bin,
                ((0, pad_h), (0, pad_w)),
                mode=pad_mode,
            )
        else:
            rgb_pad = work_rgb
            mask_pad = work_mask_bin

        # Normalize image to [0, 1] float32 [1, 3, H_pad, W_pad] and binary mask [1, 1, H_pad, W_pad]
        img_t = (
            torch.from_numpy(np.ascontiguousarray(rgb_pad, dtype=np.float32) / 255.0)
            .permute(2, 0, 1)
            .unsqueeze(0)
            .to(self.device, non_blocking=self.use_cuda)
        )
        mask_t = (
            torch.from_numpy((mask_pad > 0.5).astype(np.float32))
            .unsqueeze(0)
            .unsqueeze(0)
            .to(self.device, non_blocking=self.use_cuda)
        )

        if self.use_cuda:
            torch.cuda.synchronize()
        t0 = time.perf_counter()

        out_t = self.model(img_t, mask_t)

        if self.use_cuda:
            torch.cuda.synchronize()
        infer_ms = (time.perf_counter() - t0) * 1000.0

        # Empirically verified: official big-lama.pt outputs [0.0, 1.0] float32.
        # Guard against any [0, 255] TorchScript export dynamically as well.
        pred = out_t[0].detach().float().permute(1, 2, 0).cpu().numpy()
        pred = pred[:work_h, :work_w, :]
        pred_max = float(np.nanmax(pred)) if pred.size else 1.0
        if pred_max <= 1.5:
            pred = np.clip(pred, 0.0, 1.0) * 255.0
        else:
            pred = np.clip(pred, 0.0, 255.0)

        if (work_w, work_h) != (orig_w, orig_h):
            pred_u8 = np.clip(np.rint(pred), 0, 255).astype(np.uint8)
            pred = np.asarray(
                Image.fromarray(pred_u8, mode="RGB").resize(
                    (orig_w, orig_h), Image.Resampling.LANCZOS
                ),
                dtype=np.float32,
            )

        # Composite ONLY inside the mask:
        # - Unmasked pixels (mask_f == 0) remain 100% bit-exact original RGB.
        # - Binary masked pixels (mask_f >= 1) use 100% Big-LaMa prediction (zero watermark halo).
        # - Soft-edge mask pixels (0 < mask_f < 1) use smooth feathered alpha transition.
        if has_soft_edges:
            if feather_px > 0:
                soft_pil = Image.fromarray(
                    np.clip(np.rint(mask_f * 255.0), 0, 255).astype(np.uint8), mode="L"
                ).filter(ImageFilter.GaussianBlur(radius=min(feather_px, 4) * 0.5))
                soft_f = np.asarray(soft_pil, dtype=np.float32) / 255.0
                comp_alpha = np.where(
                    mask_f <= 0.0,
                    0.0,
                    np.where(mask_f >= 1.0, 1.0, np.clip(soft_f, 0.0, 1.0)),
                )
            else:
                comp_alpha = np.clip(mask_f, 0.0, 1.0)
            comp_rgb = np.rint(
                orig_rgb.astype(np.float32) * (1.0 - comp_alpha[:, :, None])
                + pred * comp_alpha[:, :, None]
            )
            out_rgb = np.where(
                mask_f[:, :, None] > 0.0,
                np.clip(comp_rgb, 0, 255).astype(np.uint8),
                orig_rgb,
            )
        else:
            pred_u8 = np.clip(np.rint(pred), 0, 255).astype(np.uint8)
            out_rgb = np.where(mask_f[:, :, None] > 0.0, pred_u8, orig_rgb)

        out_rgba = np.empty((orig_h, orig_w, 4), dtype=np.uint8)
        out_rgba[:, :, :3] = out_rgb
        out_rgba[:, :, 3] = orig_alpha  # 100% bit-exact alpha preservation
        return out_rgba, [w_pad, h_pad], infer_ms


def serve_stdio(engine: BigLaMaEngine):
    print(
        json.dumps(
            {
                "ready": True,
                "device": str(engine.device),
                "model": "big-lama",
                "provider": engine.provider,
            }
        ),
        flush=True,
    )
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            cmd = str(req.get("cmd", "inpaint")).lower()
            if cmd == "ping":
                print(
                    json.dumps(
                        {
                            "ok": True,
                            "device": str(engine.device),
                            "model": "big-lama",
                            "provider": engine.provider,
                        }
                    ),
                    flush=True,
                )
                continue
            if cmd == "quit":
                print(json.dumps({"ok": True}), flush=True)
                break
            if cmd != "inpaint":
                print(
                    json.dumps({"ok": False, "error": f"Unknown cmd: {cmd}"}),
                    flush=True,
                )
                continue

            rgba, mask_u8, is_raw = _decode_inputs(req)
            max_side = int(req.get("max_side", req.get("maxSide", 1024)))
            feather = int(req.get("feather", 3))
            out_rgba, infer_size, infer_ms = engine.inpaint(
                rgba, mask_u8, max_side=max_side, feather=feather
            )
            print(
                json.dumps(
                    {
                        "ok": True,
                        "image_b64": _encode_output(out_rgba, is_raw),
                        "provider": engine.provider,
                        "model": "big-lama",
                        "time_ms": round(infer_ms, 2),
                        "infer_size": infer_size,
                    }
                ),
                flush=True,
            )
        except Exception as exc:
            print(json.dumps({"ok": False, "error": str(exc)}), flush=True)


def main():
    parser = argparse.ArgumentParser(description="Big-LaMa PyTorch CUDA Worker")
    parser.add_argument(
        "--model",
        "--models",
        dest="model",
        default="models/big-lama.pt",
        help="Path to big-lama.pt or models directory",
    )
    args = parser.parse_args()
    engine = BigLaMaEngine(resolve_model_path(args.model))
    serve_stdio(engine)


if __name__ == "__main__":
    main()
