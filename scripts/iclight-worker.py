#!/usr/bin/env python3
"""
Official IC-Light (lllyasviel/ic-light, Apache-2.0) PyTorch CUDA FP16 Worker.

Runs as a persistent JSON-lines child process managed by `scripts/gpu-sidecar.py`,
or standalone for CLI verification:
  python scripts/iclight-worker.py --models models/ic-light

Architecture (exact match with lllyasviel/IC-Light gradio_demo.py):
  1. Loads SD1.5 FP16 UNet, VAE, CLIP text encoder, tokenizer & Karras DPM++ 2M.
  2. Expands unet.conv_in from 4 -> 8 channels ([noisy_latent, fg_latent]).
  3. Applies iclight_sd15_fc.safetensors offset weights onto base UNet.
  4. Generates directional studio lighting field from (preset, angle, rim, envColor).
  5. Runs 18-step deterministic Karras SDEdit/img2img conditioned on fg_latent.
  6. Commercial E-Commerce Product Guard:
     - Preserves original alpha channel bit-for-bit (zero edge bleed).
     - Transfers high-frequency detail residual (logos, silkscreen text, knurling)
       from original high-res photo onto the IC-Light physical lighting result.
     - Blends smoothly by user `strength` (0..100).
"""

import argparse
import base64
import json
import math
import os
import sys
import time
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter
import torch
from safetensors.torch import load_file
from diffusers import (
    AutoencoderKL,
    DPMSolverMultistepScheduler,
    StableDiffusionImg2ImgPipeline,
    UNet2DConditionModel,
)
from transformers import CLIPTextModel, CLIPTokenizer


PRESET_PROMPTS = {
    "dark-rim": (
        "commercial studio product photography, dramatic studio rim lighting, "
        "crisp specular metallic reflections, sleek dark studio atmosphere, sharp focus, 8k",
        "lowres, blurry, cartoon, distorted text, watermark, overexposed, noisy, deformed",
    ),
    "studio-soft": (
        "commercial e-commerce studio photography, soft directional softbox key light, "
        "clean natural reflections, subtle studio shading, sharp focus, 8k",
        "lowres, blurry, harsh shadows, cartoon, distorted text, watermark, overexposed, noisy, deformed",
    ),
    "metallic": (
        "luxury CNC machined hardware studio photography, directional softbox key light, "
        "crisp metallic specular highlights and bevel rim reflections, neutral studio, sharp focus, 8k",
        "lowres, blurry, flat lighting, color cast, cartoon, distorted text, watermark, overexposed, noisy, deformed",
    ),
    "sculpt": (
        "luxury industrial hardware photography, sculpted directional key light, "
        "crisp 3d highlights and refined bounce shadows, commercial studio, sharp focus, 8k",
        "lowres, blurry, flat lighting, cartoon, distorted text, watermark, noisy, deformed",
    ),
}

# Per-preset physical illumination transfer budgets:
# - max_median_shift: tight albedo anchor ceiling for body median luminance
# - target_spread: desired directional shading IQR contrast around median
# - spec_gain: Fresnel specular catchlight strength (independent of dark diffuse albedo)
# - rim_boost: silhouette grazing rim catchlight multiplier
PRESET_PHYSICS = {
    "studio-soft": {
        "max_median_shift": 0.075,
        "target_spread": 0.30,
        "spec_gain": 0.28,
        "rim_boost": 0.35,
        "rim_tint": (255.0, 253.0, 249.0),
    },
    "dark-rim": {
        "max_median_shift": 0.085,
        "target_spread": 0.44,
        "spec_gain": 0.56,
        "rim_boost": 0.80,
        "rim_tint": (228.0, 238.0, 252.0),
    },
    "metallic": {
        "max_median_shift": 0.095,
        "target_spread": 0.48,
        "spec_gain": 0.68,
        "rim_boost": 0.74,
        "rim_tint": (244.0, 248.0, 255.0),
    },
    "sculpt": {
        "max_median_shift": 0.095,
        "target_spread": 0.44,
        "spec_gain": 0.52,
        "rim_boost": 0.58,
        "rim_tint": (250.0, 248.0, 244.0),
    },
}


def pick_infer_size(width: int, height: int, max_side: int = 576):
    """Choose aspect-preserving multiple-of-64 resolution fast for RTX 3090 (~1.2s)."""
    scale = min(max_side / max(width, height), 1.0)
    w = max(256, int(round((width * scale) / 64.0)) * 64)
    h = max(256, int(round((height * scale) / 64.0)) * 64)
    return w, h


def rgb_to_ycbcr709(rgb: np.ndarray):
    """Exact Rec.709 RGB [0..255] -> (Y, Cb, Cr)."""
    r = rgb[:, :, 0]
    g = rgb[:, :, 1]
    b = rgb[:, :, 2]
    y = 0.2126 * r + 0.7152 * g + 0.0722 * b
    cb = (b - y) / 1.8556
    cr = (r - y) / 1.5748
    return y, cb, cr


def ycbcr709_to_rgb_gamut_safe(y: np.ndarray, cb: np.ndarray, cr: np.ndarray) -> np.ndarray:
    """
    Exact inverse Rec.709 YCbCr -> RGB with hue-preserving luminance-locked gamut
    mapping so bright highlights and deep shadows never clip channels unevenly.
    """
    y_c = np.clip(y, 0.0, 255.0)
    r = y_c + 1.5748 * cr
    g = y_c - 0.187324 * cb - 0.468124 * cr
    b = y_c + 1.8556 * cb

    max_c = np.maximum(np.maximum(r, g), b)
    min_c = np.minimum(np.minimum(r, g), b)

    scale = np.ones_like(y_c, dtype=np.float32)
    over = max_c > 255.0
    if np.any(over):
        s_hi = (255.0 - y_c[over]) / np.maximum(max_c[over] - y_c[over], 1e-4)
        scale[over] = np.minimum(scale[over], np.clip(s_hi, 0.0, 1.0))
    under = min_c < 0.0
    if np.any(under):
        s_lo = y_c[under] / np.maximum(y_c[under] - min_c[under], 1e-4)
        scale[under] = np.minimum(scale[under], np.clip(s_lo, 0.0, 1.0))

    cb_s = cb * scale
    cr_s = cr * scale
    out = np.empty((y_c.shape[0], y_c.shape[1], 3), dtype=np.float32)
    out[:, :, 0] = y_c + 1.5748 * cr_s
    out[:, :, 1] = y_c - 0.187324 * cb_s - 0.468124 * cr_s
    out[:, :, 2] = y_c + 1.8556 * cb_s
    return np.clip(out, 0.0, 255.0)


def gaussian_blur_2d(field: np.ndarray, radius: float) -> np.ndarray:
    """Exact separable float32 Gaussian blur in pure NumPy (no Pillow mode restrictions)."""
    sigma = max(float(radius), 0.25)
    k_half = max(1, int(math.ceil(sigma * 2.6)))
    xs = np.arange(-k_half, k_half + 1, dtype=np.float32)
    kernel = np.exp(-0.5 * (xs / sigma) ** 2)
    kernel /= float(np.sum(kernel))

    h, w = field.shape
    padded_x = np.pad(field.astype(np.float32, copy=False), ((0, 0), (k_half, k_half)), mode="edge")
    tmp = np.zeros((h, w), dtype=np.float32)
    for i, kv in enumerate(kernel):
        tmp += padded_x[:, i : i + w] * kv

    padded_y = np.pad(tmp, ((k_half, k_half), (0, 0)), mode="edge")
    out = np.zeros((h, w), dtype=np.float32)
    for i, kv in enumerate(kernel):
        out += padded_y[i : i + h, :] * kv
    return out


def alpha_weighted_blur_2d(field: np.ndarray, alpha_f: np.ndarray, radius: float) -> np.ndarray:
    """Normalized convolution Gaussian blur so transparent background pixels never bleed."""
    num = gaussian_blur_2d(field * alpha_f, radius)
    den = gaussian_blur_2d(alpha_f, radius)
    return num / np.maximum(den, 1e-4)


def soft_highlight_shoulder(y: np.ndarray, knee: float = 208.0, ceiling: float = 253.0) -> np.ndarray:
    """C1-smooth highlight rolloff preventing specular clipping on bright silver/white areas."""
    out = y.copy()
    hi = y > knee
    if np.any(hi):
        head = max(ceiling - knee, 1.0)
        out[hi] = knee + head * np.tanh((y[hi] - knee) / head)
    return np.clip(out, 0.0, 255.0)


def compute_silhouette_rim_band(alpha_f: np.ndarray, angle_deg: float, width: int, height: int) -> np.ndarray:
    """
    Directional grazing-angle silhouette band from blurred alpha gradient.
    Produces a smooth rim catchlight concentrated along the key-facing bevel edge.
    """
    rad = math.radians(angle_deg)
    lx = math.sin(rad)
    ly = -math.cos(rad)

    rim_r = max(2.0, min(width, height) * 0.011)
    a_blur = gaussian_blur_2d(alpha_f, rim_r)
    gy, gx = np.gradient(a_blur)
    nx = -gx
    ny = -gy
    gmag = np.sqrt(nx * nx + ny * ny) + 1e-6
    dir_align = np.clip((nx * lx + ny * ly) / gmag, -1.0, 1.0)

    edge_band = np.clip((0.995 - a_blur) * 2.4, 0.0, 1.0) * (alpha_f > 0.15)
    side_w = 0.22 + 0.78 * np.clip((dir_align + 0.35) / 1.2, 0.0, 1.0)
    return np.clip(edge_band * side_w, 0.0, 1.0)


def build_lighting_bg(w: int, h: int, angle_deg: float, preset: str, rim: int, env_rgb):
    """
    Build directional studio lighting gradient matching our studio clock coordinates:
      angle = 0°   -> top overhead
      angle = -45° -> top-left softbox (default)
      angle = +45° -> top-right softbox
    """
    rad = math.radians(angle_deg)
    lx = math.sin(rad)
    ly = -math.cos(rad)

    xs = np.linspace(-1.0, 1.0, w, dtype=np.float32)[None, :]
    ys = np.linspace(-1.0, 1.0, h, dtype=np.float32)[:, None]
    proj = xs * lx + ys * ly  # [-1.41, +1.41], higher toward light source
    t = np.clip((proj + 1.0) * 0.5, 0.0, 1.0)

    er, eg, eb = [float(c) for c in (env_rgb or (28, 32, 40))]
    env = np.array([er, eg, eb], dtype=np.float32)

    if preset == "dark-rim":
        # Deep studio backdrop with crisp cool-white directional rim gradient
        dark = env * 0.65 + np.array([14.0, 16.0, 20.0], dtype=np.float32) * 0.35
        bright = np.array([232.0, 238.0, 248.0], dtype=np.float32)
        curve = np.power(t, 1.45)
        if rim > 0:
            edge = np.clip(np.sqrt(xs * xs + ys * ys) - 0.55, 0.0, 1.0)
            curve = np.clip(curve + edge * (rim / 100.0) * 0.35, 0.0, 1.0)
    elif preset == "metallic":
        # High-contrast neutral studio strip-light gradient for CNC/anodized hardware
        dark = env * 0.45 + np.array([20.0, 22.0, 26.0], dtype=np.float32) * 0.55
        bright = np.array([248.0, 250.0, 252.0], dtype=np.float32)
        curve = np.power(t, 1.55)
        if rim > 0:
            edge = np.clip(np.sqrt(xs * xs + ys * ys) - 0.58, 0.0, 1.0)
            curve = np.clip(curve + edge * (rim / 100.0) * 0.32, 0.0, 1.0)
    elif preset == "sculpt":
        dark = env * 0.5 + np.array([24.0, 26.0, 30.0], dtype=np.float32) * 0.5
        bright = np.array([248.0, 245.0, 240.0], dtype=np.float32)
        curve = np.power(t, 1.25)
    else:  # studio-soft
        # Controlled directional softbox gradient (avoids flat bright ambient washout)
        dark = env * 0.25 + np.array([68.0, 72.0, 78.0], dtype=np.float32) * 0.75
        bright = np.array([242.0, 244.0, 248.0], dtype=np.float32)
        curve = 0.12 + 0.88 * np.power(t, 1.2)

    bg = dark[None, None, :] * (1.0 - curve[:, :, None]) + bright[None, None, :] * curve[:, :, None]
    return np.clip(np.rint(bg), 0, 255).astype(np.uint8)


class ICLightEngine:
    def __init__(self, iclight_dir: Path):
        self.iclight_dir = iclight_dir
        self.sd15_dir = iclight_dir / "sd15"
        self.offset_path = iclight_dir / "iclight_sd15_fc.safetensors"
        if not self.offset_path.is_file():
            raise FileNotFoundError(f"Missing {self.offset_path}")
        if not (self.sd15_dir / "unet" / "diffusion_pytorch_model.fp16.safetensors").is_file():
            raise FileNotFoundError(f"Missing SD1.5 FP16 UNet in {self.sd15_dir}")

        self.device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
        self.dtype = torch.float16 if self.device.type == "cuda" else torch.float32

        t0 = time.perf_counter()
        self.tokenizer = CLIPTokenizer.from_pretrained(str(self.sd15_dir), subfolder="tokenizer")
        self.text_encoder = CLIPTextModel.from_pretrained(
            str(self.sd15_dir), subfolder="text_encoder", torch_dtype=self.dtype, variant="fp16"
        )
        self.vae = AutoencoderKL.from_pretrained(
            str(self.sd15_dir), subfolder="vae", torch_dtype=self.dtype, variant="fp16"
        )
        self.unet = UNet2DConditionModel.from_pretrained(
            str(self.sd15_dir), subfolder="unet", torch_dtype=self.dtype, variant="fp16"
        )

        # Official IC-Light 4ch -> 8ch conv_in expansion
        with torch.no_grad():
            new_conv_in = torch.nn.Conv2d(
                8,
                self.unet.conv_in.out_channels,
                self.unet.conv_in.kernel_size,
                self.unet.conv_in.stride,
                self.unet.conv_in.padding,
            ).to(dtype=self.dtype)
            new_conv_in.weight.zero_()
            new_conv_in.weight[:, :4, :, :].copy_(self.unet.conv_in.weight)
            if self.unet.conv_in.bias is not None:
                new_conv_in.bias.copy_(self.unet.conv_in.bias)
            self.unet.conv_in = new_conv_in

        # Apply official IC-Light offset weights
        sd_offset = load_file(str(self.offset_path), device="cpu")
        unet_sd = self.unet.state_dict()
        applied = 0
        with torch.no_grad():
            for k, v in sd_offset.items():
                if k in unet_sd and unet_sd[k].shape == v.shape:
                    unet_sd[k].add_(v.to(dtype=unet_sd[k].dtype))
                    applied += 1
        del sd_offset

        # Hook unet.forward to concatenate foreground latent condition (official IC-Light pattern)
        orig_forward = self.unet.forward

        def hooked_forward(sample, timestep, encoder_hidden_states, **kwargs):
            c_concat = kwargs.pop("cross_attention_kwargs", None) or {}
            concat_conds = c_concat.get("concat_conds", None)
            if concat_conds is not None:
                c = concat_conds.to(device=sample.device, dtype=sample.dtype)
                if c.shape[0] != sample.shape[0]:
                    c = c.repeat(sample.shape[0] // c.shape[0], 1, 1, 1)
                sample = torch.cat([sample, c], dim=1)
            return orig_forward(sample, timestep, encoder_hidden_states, **kwargs)

        self.unet.forward = hooked_forward

        self.scheduler = DPMSolverMultistepScheduler.from_pretrained(
            str(self.sd15_dir),
            subfolder="scheduler",
            use_karras_sigmas=True,
            algorithm_type="dpmsolver++",
        )

        self.pipe = StableDiffusionImg2ImgPipeline(
            vae=self.vae,
            text_encoder=self.text_encoder,
            tokenizer=self.tokenizer,
            unet=self.unet,
            scheduler=self.scheduler,
            safety_checker=None,
            feature_extractor=None,
            requires_safety_checker=False,
        ).to(self.device)
        self.pipe.set_progress_bar_config(disable=True)
        if self.device.type == "cuda":
            try:
                self.pipe.enable_attention_slicing(1)
            except Exception:
                pass

        elapsed = int((time.perf_counter() - t0) * 1000)
        print(
            f"[iclight-worker] Ready on {self.device} ({self.dtype}) "
            f"applied={applied} tensors in {elapsed}ms",
            file=sys.stderr,
            flush=True,
        )

    @torch.inference_mode()
    def relight(
        self,
        rgba_bytes: bytes,
        width: int,
        height: int,
        preset: str = "dark-rim",
        strength: int = 45,
        angle: float = -45.0,
        rim: int = 50,
        wrap: int = 25,
        env_color=None,
        steps: int = 18,
        cfg_scale: float = 2.0,
        seed: int = 12345,
    ):
        rgba = np.frombuffer(rgba_bytes, dtype=np.uint8).reshape((height, width, 4)).copy()
        orig_rgb = rgba[:, :, :3]
        orig_a = rgba[:, :, 3]

        # Skip if strength and rim are both 0
        eff_blend = max(float(strength), float(rim) * 0.65) / 100.0
        if eff_blend <= 0.01 or preset == "off":
            return rgba.tobytes()

        iw, ih = pick_infer_size(width, height, max_side=576)

        # Prepare gray-matted foreground image (exact official IC-Light convention: fg * a + 127 * (1 - a))
        a_f = orig_a.astype(np.float32) / 255.0
        fg_comp = orig_rgb.astype(np.float32) * a_f[:, :, None] + 127.0 * (1.0 - a_f[:, :, None])
        fg_pil = Image.fromarray(np.clip(np.rint(fg_comp), 0, 255).astype(np.uint8), mode="RGB").resize(
            (iw, ih), Image.Resampling.LANCZOS
        )

        # Encode foreground into VAE latent (scaled by scaling_factor)
        fg_np = np.asarray(fg_pil, dtype=np.float32) / 127.5 - 1.0
        fg_t = torch.from_numpy(fg_np).permute(2, 0, 1).unsqueeze(0).to(self.device, dtype=self.dtype)
        fg_latent = self.vae.encode(fg_t).latent_dist.mode() * self.vae.config.scaling_factor

        # Build studio directional lighting init image
        bg_arr = build_lighting_bg(iw, ih, angle, preset, rim, env_color)
        init_pil = Image.fromarray(bg_arr, mode="RGB")

        prompt, neg_prompt = PRESET_PROMPTS.get(preset, PRESET_PROMPTS["studio-soft"])
        generator = torch.Generator(device=self.device).manual_seed(int(seed))

        out_img = self.pipe(
            prompt=prompt,
            negative_prompt=neg_prompt,
            image=init_pil,
            strength=0.90,
            num_inference_steps=max(10, min(30, int(steps))),
            guidance_scale=float(cfg_scale),
            generator=generator,
            cross_attention_kwargs={"concat_conds": fg_latent},
        ).images[0]

        # Upscale physical lighting output smoothly back to native resolution
        relit_full = np.asarray(
            out_img.resize((width, height), Image.Resampling.LANCZOS), dtype=np.float32
        )
        del fg_t, fg_latent, out_img

        # Scientifically Sound Albedo-Anchored Physical Illumination Transfer:
        # 1. Measure opaque interior material luminance & chroma statistics
        orig_f = orig_rgb.astype(np.float32)
        mask = a_f > 0.85
        if int(np.count_nonzero(mask)) < 64:
            mask = a_f > 0.25
        if not np.any(mask):
            return rgba.tobytes()

        y0, cb0, cr0 = rgb_to_ycbcr709(orig_f)
        y1, cb1, cr1 = rgb_to_ycbcr709(relit_full)

        # 2. Extract albedo-cancelled smooth directional shading field S_norm = (Y1_s / Y0_s) / median.
        #    Weight by body-albedo proximity so small bright silkscreen markings (e.g. white CIKR on
        #    anodized black) cannot create false shading dips where IC-Light saturates near 255.
        l0_p25, l0_med_arr, l0_p75 = np.percentile(y0[mask], [25, 50, 75])
        l0_med = float(l0_med_arr)
        l0_iqr = float(l0_p75 - l0_p25)
        body_sigma = max(55.0, l0_iqr * 2.2)
        w_body = a_f * (0.04 + 0.96 * np.exp(-np.square((y0 - l0_med) / body_sigma)))

        r_smooth = max(10.0, min(width, height) * 0.024)
        y0_s = alpha_weighted_blur_2d(y0, w_body, r_smooth)
        y1_s = alpha_weighted_blur_2d(y1, w_body, r_smooth)

        ratio_raw = (y1_s + 14.0) / (y0_s + 14.0)
        ratio_med = float(np.median(ratio_raw[mask]))
        s_norm = ratio_raw / max(ratio_med, 1e-4)

        phys = PRESET_PHYSICS.get(preset, PRESET_PHYSICS["studio-soft"])
        strength_w = float(np.clip(strength / 100.0, 0.0, 1.0))
        shade_mix = float(np.clip(0.32 + 0.68 * strength_w, 0.0, 1.0)) if strength > 0 else 0.0

        l1_med = float(np.median(y1[mask]))
        s_p25, s_p75 = np.percentile(s_norm[mask], [25, 75])
        s_spread = float(s_p75 - s_p25)

        # Preserve strong 3D directional shading without washing out dark metal or crushing bright silver
        bright_mat = float(np.clip((l0_med - 100.0) / 100.0, 0.0, 1.0))
        target_spread = phys["target_spread"] * (0.55 + 0.45 * strength_w) * (1.0 - 0.34 * bright_mat)
        gamma_s = float(np.clip(target_spread / max(s_spread, 0.08), 0.75, 1.50))
        min_s = 0.48 + 0.20 * bright_mat
        max_s = 1.78 - 0.28 * bright_mat
        s_shaped = np.clip(np.power(np.clip(s_norm, 0.25, 2.8), gamma_s), min_s, max_s)
        s_shaped = s_shaped / max(float(np.median(s_shaped[mask])), 1e-4)
        s_eff = 1.0 + (s_shaped - 1.0) * shade_mix

        # 3. Tight albedo anchor for body median luminance (smooth tanh ceiling by preset)
        max_shift = phys["max_median_shift"] * (0.45 + 0.55 * eff_blend)
        log_drift = math.log((l1_med + 6.0) / (l0_med + 6.0))
        anchor_gain = math.exp(
            max_shift * math.tanh(log_drift / max(max_shift * 2.2, 0.04))
        )
        y_diff = y0 * anchor_gain * s_eff

        # 4. Separate Fresnel specular & studio rim catchlights (independent of dark diffuse albedo)
        l1_p75, l1_p98 = np.percentile(y1[mask], [75, 98])
        ic_spec = np.clip((y1 - l1_p75) / max(float(l1_p98 - l1_p75), 18.0), 0.0, 1.35)
        ic_spec = np.where(y1 > l1_med, ic_spec, 0.0)
        dark_headroom = np.clip((218.0 - y0) / 172.0, 0.10, 1.0)
        ic_spec_lift = (
            np.power(ic_spec, 1.45)
            * phys["spec_gain"]
            * 56.0
            * max(shade_mix, 0.35 * (rim / 100.0))
            * dark_headroom
        )

        rim_lift = np.zeros_like(y0, dtype=np.float32)
        if rim > 0:
            rim_band = compute_silhouette_rim_band(a_f, angle, width, height)
            rim_w = (float(rim) / 100.0) * phys["rim_boost"]
            rim_lift = rim_band * rim_w * 82.0 * np.clip((232.0 - y0) / 186.0, 0.10, 1.0)

        spec_total = ic_spec_lift + rim_lift
        y_out = soft_highlight_shoulder(y_diff + spec_total, knee=208.0, ceiling=253.0)

        # 5. Chroma fidelity anchoring (zero-mean local bounce tint only; preserves FDE/colored hue)
        chroma_scale = np.clip(y_diff / np.maximum(y0, 14.0), 0.55, 1.35)
        spec_desat = np.clip(1.0 - spec_total / 210.0, 0.45, 1.0)
        cb_out = cb0 * chroma_scale * spec_desat
        cr_out = cr0 * chroma_scale * spec_desat

        cb1_ac = cb1 - float(np.median(cb1[mask]))
        cr1_ac = cr1 - float(np.median(cr1[mask]))
        cb_out = cb_out + cb1_ac * (0.08 * shade_mix)
        cr_out = cr_out + cr1_ac * (0.08 * shade_mix)

        if rim > 0:
            rt_r, rt_g, rt_b = phys["rim_tint"]
            rt_y = 0.2126 * rt_r + 0.7152 * rt_g + 0.0722 * rt_b
            rt_cb = (rt_b - rt_y) / 1.8556
            rt_cr = (rt_r - rt_y) / 1.5748
            rim_t = np.clip(rim_lift / 180.0, 0.0, 0.45)
            cb_out = cb_out + rt_cb * rim_t
            cr_out = cr_out + rt_cr * rim_t

        blended = ycbcr709_to_rgb_gamut_safe(y_out, cb_out, cr_out)

        # 6. Alpha-weighted high-frequency detail guard (zero edge bleed; locks crisp silkscreen
        #    & micro-knurling cleanly without oversharpening/ringing)
        hf_r = 2.0
        hf_y = y0 - alpha_weighted_blur_2d(y0, a_f, hf_r)
        # Compensate only where shadow damping or highlight shoulder slightly attenuated native detail
        hf_gain = np.clip(0.06 + np.maximum(0.0, 1.0 - s_eff) * 0.22, 0.06, 0.20)
        blended = np.clip(blended + (hf_y * hf_gain)[:, :, None], 0.0, 255.0)

        # Subtle environment wrap on semi-transparent boundary if requested
        if wrap > 0 and env_color:
            env = np.array(env_color, dtype=np.float32).reshape((1, 1, 3))
            edge_w = (1.0 - a_f) * (a_f > 0.06) * (wrap / 100.0) * 0.35
            blended = blended * (1.0 - edge_w[:, :, None]) + env * edge_w[:, :, None]

        # Smoothly gate relight near-zero alpha so tiny neural-matte corner haze
        # (a < 5%) never darkens into gray smudges on Amazon #FFFFFF exports
        rel_vis = np.clip((a_f - 0.05) / 0.12, 0.0, 1.0)
        final_rgb = orig_rgb.astype(np.float32) * (1.0 - rel_vis[:, :, None]) + blended * rel_vis[:, :, None]
        out_rgba = np.empty((height, width, 4), dtype=np.uint8)
        out_rgba[:, :, :3] = np.clip(np.rint(final_rgb), 0, 255).astype(np.uint8)
        out_rgba[:, :, 3] = orig_a  # 100% bit-exact alpha lock!
        return out_rgba.tobytes()


def serve_stdio(engine: ICLightEngine):
    print(json.dumps({"ready": True, "device": str(engine.device)}), flush=True)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            if req.get("cmd") == "ping":
                print(json.dumps({"ok": True}), flush=True)
                continue
            t0 = time.perf_counter()
            rgba = base64.b64decode(req["rgbaBase64"])
            out = engine.relight(
                rgba,
                int(req["width"]),
                int(req["height"]),
                preset=str(req.get("preset", "dark-rim")),
                strength=int(req.get("strength", 45)),
                angle=float(req.get("angle", -45.0)),
                rim=int(req.get("rim", 50)),
                wrap=int(req.get("wrap", 25)),
                env_color=req.get("envColor"),
                steps=int(req.get("steps", 18)),
                cfg_scale=float(req.get("cfg", 2.0)),
                seed=int(req.get("seed", 12345)),
            )
            elapsed_ms = int((time.perf_counter() - t0) * 1000)
            print(
                json.dumps(
                    {
                        "ok": True,
                        "rgbaBase64": base64.b64encode(out).decode("ascii"),
                        "elapsedMs": elapsed_ms,
                    }
                ),
                flush=True,
            )
        except Exception as exc:
            print(json.dumps({"ok": False, "error": str(exc)}), flush=True)


def main():
    parser = argparse.ArgumentParser(description="IC-Light PyTorch CUDA FP16 Worker")
    parser.add_argument("--models", default="models/ic-light")
    args = parser.parse_args()
    engine = ICLightEngine(Path(args.models).resolve())
    serve_stdio(engine)


if __name__ == "__main__":
    main()
