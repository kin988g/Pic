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
        "commercial e-commerce studio photography, soft diffused softbox key light, "
        "clean natural reflections, balanced studio fill light, sharp focus, 8k",
        "lowres, blurry, harsh shadows, cartoon, distorted text, watermark, noisy, deformed",
    ),
    "sculpt": (
        "luxury industrial hardware photography, sculpted directional key light, "
        "crisp 3d highlights and refined bounce shadows, commercial studio, sharp focus, 8k",
        "lowres, blurry, flat lighting, cartoon, distorted text, watermark, noisy, deformed",
    ),
}


def pick_infer_size(width: int, height: int, max_side: int = 576):
    """Choose aspect-preserving multiple-of-64 resolution fast for RTX 3090 (~1.2s)."""
    scale = min(max_side / max(width, height), 1.0)
    w = max(256, int(round((width * scale) / 64.0)) * 64)
    h = max(256, int(round((height * scale) / 64.0)) * 64)
    return w, h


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
        # Add subtle edge rim boost on opposite edge when rim > 0
        if rim > 0:
            edge = np.clip(np.sqrt(xs * xs + ys * ys) - 0.55, 0.0, 1.0)
            curve = np.clip(curve + edge * (rim / 100.0) * 0.35, 0.0, 1.0)
    elif preset == "sculpt":
        dark = env * 0.5 + np.array([24.0, 26.0, 30.0], dtype=np.float32) * 0.5
        bright = np.array([248.0, 245.0, 240.0], dtype=np.float32)
        curve = np.power(t, 1.25)
    else:  # studio-soft
        dark = env * 0.35 + np.array([96.0, 100.0, 108.0], dtype=np.float32) * 0.65
        bright = np.array([246.0, 247.0, 250.0], dtype=np.float32)
        curve = 0.25 + 0.75 * t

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

        # Commercial Product Detail Guard:
        # Preserve high-frequency logos / silkscreen markings / micro-texture from original photo
        orig_f = orig_rgb.astype(np.float32)
        orig_low = np.asarray(
            Image.fromarray(orig_rgb, mode="RGB").filter(ImageFilter.GaussianBlur(radius=2.2)),
            dtype=np.float32,
        )
        high_freq = orig_f - orig_low
        relit_sharp = np.clip(relit_full + high_freq * 0.72, 0.0, 255.0)

        # Blend strength (0..1) inside foreground alpha only; keep transparent pixels clean
        alpha_blend = min(1.0, max(0.15, eff_blend * 1.15))
        blended = orig_f * (1.0 - alpha_blend) + relit_sharp * alpha_blend

        # Subtle environment wrap on semi-transparent boundary if requested
        if wrap > 0 and env_color:
            env = np.array(env_color, dtype=np.float32).reshape((1, 1, 3))
            edge_w = (1.0 - a_f) * (a_f > 0.02) * (wrap / 100.0) * 0.35
            blended = blended * (1.0 - edge_w[:, :, None]) + env * edge_w[:, :, None]

        out_rgba = np.empty((height, width, 4), dtype=np.uint8)
        out_rgba[:, :, :3] = np.clip(np.rint(blended), 0, 255).astype(np.uint8)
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
