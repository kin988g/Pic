#!/usr/bin/env python3
"""
Truthful RTX 3090 Benchmark: Big-LaMa FFC (PyTorch CUDA) vs MI-GAN 512px (CUDA ORT)

Starts `scripts/gpu-sidecar.py` on an isolated test port (--port 7866), verifies
/health capability & engine discovery, runs 4 hard realistic e-commerce torture
cases through the real POST /v1/inpaint endpoint, measures exact pixel metrics
(Masked MAE, Masked PSNR, Boundary Seam Error, Unmasked Max Diff, Warm Latency),
and renders a labeled side-by-side comparison sheet to:
  E:\\codexproj\\Pic\\output\\lama-vs-migan-compare.png
"""

import argparse
import base64
import json
import math
import os
import statistics
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont


def load_font(size: int, cjk: bool = False):
    candidates = (
        [
            r"C:\Windows\Fonts\msyhbd.ttc",
            r"C:\Windows\Fonts\msyh.ttc",
            r"C:\Windows\Fonts\simhei.ttf",
        ]
        if cjk
        else [
            r"C:\Windows\Fonts\segoeui.ttf",
            r"C:\Windows\Fonts\arial.ttf",
            r"C:\Windows\Fonts\consola.ttf",
        ]
    )
    for path in candidates:
        if os.path.isfile(path):
            try:
                return ImageFont.truetype(path, size=size)
            except Exception:
                continue
    return ImageFont.load_default()


def build_case1_diamond_knurling():
    """Case 1: 1024x1024 CNC periodic metal diamond knurling with large 280x120 central occlusion."""
    rng = np.random.default_rng(101)
    h = w = 1024
    y, x = np.mgrid[0:h, 0:w].astype(np.float32)

    # Cylindrical metallic shading across vertical CNC barrel + subtle top-left key light
    cyl = 0.72 + 0.28 * np.cos((x - w * 0.45) / (w * 0.48) * np.pi * 0.5)
    grad = 0.90 + 0.14 * (1.0 - y / h)

    # Periodic diamond knurling (period = 32px) with crisp pyramid ridges
    u = ((x + y) / 32.0) % 1.0
    v = ((x - y) / 32.0) % 1.0
    du = 1.0 - 2.0 * np.abs(u - 0.5)
    dv = 1.0 - 2.0 * np.abs(v - 0.5)
    facet = np.minimum(du, dv)
    specular = np.power(np.clip(facet, 0.0, 1.0), 1.8)
    base = (48.0 + 115.0 * facet + 42.0 * specular) * cyl * grad

    # Fine anodized micro-grain
    grain = rng.normal(0.0, 2.2, size=(h, w)).astype(np.float32)
    r = np.clip(base * 0.96 + grain, 0, 255)
    g = np.clip(base * 0.99 + grain, 0, 255)
    b = np.clip(base * 1.04 + grain, 0, 255)
    gt_rgba = np.stack([r, g, b, np.full((h, w), 255.0)], axis=-1).astype(np.uint8)

    mask = np.zeros((h, w), dtype=np.uint8)
    x0, y0, bw, bh = 372, 452, 280, 120
    mask[y0 : y0 + bh, x0 : x0 + bw] = 1

    corrupted = Image.fromarray(gt_rgba.copy(), mode="RGBA")
    draw = ImageDraw.Draw(corrupted)
    draw.rectangle([x0, y0, x0 + bw - 1, y0 + bh - 1], fill=(238, 240, 244, 255))
    draw.rectangle([x0 + 4, y0 + 4, x0 + bw - 5, y0 + bh - 5], outline=(200, 40, 40, 255), width=3)
    draw.text((x0 + 20, y0 + 38), "SUPPLIER DEMO", fill=(30, 30, 35, 255), font=load_font(30))
    return "1. Diamond Knurling (280x120)", gt_rgba, np.asarray(corrupted, dtype=np.uint8), mask


def build_case2_brushed_metal_bevel():
    """Case 2: 1024x1024 brushed dark anodized aluminum + sharp bevel with 320x90 diagonal watermark."""
    rng = np.random.default_rng(202)
    h = w = 1024
    y, x = np.mgrid[0:h, 0:w].astype(np.float32)

    # Smooth dark studio gradient backdrop
    bg_r = 26.0 + 18.0 * (1.0 - y / h) + 8.0 * (x / w)
    bg_g = 29.0 + 19.0 * (1.0 - y / h) + 9.0 * (x / w)
    bg_b = 35.0 + 22.0 * (1.0 - y / h) + 10.0 * (x / w)

    # Diagonal edge line separating studio backdrop (upper-left) and anodized metal block (lower-right)
    # Signed distance to line passing near (512, 512) tilted ~-28 deg
    signed_d = (x - 460.0) * 0.50 + (y - 490.0) * 0.866

    # Horizontal brushed aluminum streaks (row-correlated noise + metallic gradient)
    row_streaks = rng.normal(0.0, 6.5, size=(h, 1)).astype(np.float32)
    fine_streaks = rng.normal(0.0, 2.5, size=(h, w)).astype(np.float32)
    # Smooth horizontally to make realistic linear brush marks
    fine_streaks = (
        np.roll(fine_streaks, -2, axis=1)
        + np.roll(fine_streaks, -1, axis=1)
        + fine_streaks
        + np.roll(fine_streaks, 1, axis=1)
        + np.roll(fine_streaks, 2, axis=1)
    ) / 5.0
    metal_base = 64.0 + 28.0 * np.sin((x / w) * np.pi) + row_streaks + fine_streaks * 1.8

    # Sharp 14px chamfered bright specular bevel along signed_d in [0, 14]
    in_metal = signed_d >= 0.0
    bevel = np.exp(-np.power((signed_d - 6.0) / 4.2, 2.0)) * 125.0 * in_metal
    edge_shadow = np.exp(-np.power((signed_d + 5.0) / 5.5, 2.0)) * 14.0 * (~in_metal)

    r = np.where(in_metal, metal_base * 0.95 + bevel, bg_r - edge_shadow)
    g = np.where(in_metal, metal_base * 0.99 + bevel, bg_g - edge_shadow)
    b = np.where(in_metal, metal_base * 1.06 + bevel * 1.05, bg_b - edge_shadow)
    gt_rgba = np.stack(
        [np.clip(r, 0, 255), np.clip(g, 0, 255), np.clip(b, 0, 255), np.full((h, w), 255.0)],
        axis=-1,
    ).astype(np.uint8)

    # Diagonal 320x90 supplier watermark band crossing the bevel at +24 deg
    cx, cy = 510.0, 495.0
    ang = math.radians(-24.0)
    ca, sa = math.cos(ang), math.sin(ang)
    dx = x - cx
    dy = y - cy
    rx = dx * ca - dy * sa
    ry = dx * sa + dy * ca
    mask = ((np.abs(rx) <= 160.0) & (np.abs(ry) <= 45.0)).astype(np.uint8)

    # Render rotated opaque watermark banner into mask
    banner = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    bdraw = ImageDraw.Draw(banner)
    box = Image.new("RGBA", (320, 90), (242, 244, 248, 255))
    bx = ImageDraw.Draw(box)
    bx.rectangle([0, 0, 319, 89], outline=(215, 55, 55, 255), width=4)
    bx.text((18, 24), "FACTORY SAMPLE 1688", fill=(25, 28, 34, 255), font=load_font(26))
    rot = box.rotate(-24.0, expand=True, resample=Image.Resampling.BICUBIC)
    px = int(round(cx - rot.width / 2))
    py = int(round(cy - rot.height / 2))
    banner.paste(rot, (px, py), rot)
    banner_arr = np.asarray(banner, dtype=np.uint8)

    corrupted = gt_rgba.copy()
    corrupted[:, :, :3] = np.where(mask[:, :, None] > 0, banner_arr[:, :, :3], gt_rgba[:, :, :3])
    return "2. Brushed Metal + Bevel (320x90 diag)", gt_rgba, corrupted, mask


def build_case3_real_cikr_product(img_path: Path):
    """Case 3: Real CIKR rendered product image with synthetic large Chinese supplier watermark."""
    if not img_path.is_file():
        raise FileNotFoundError(f"Missing Case 3 test image: {img_path}")
    pil = Image.open(img_path).convert("RGBA")
    if pil.size != (1024, 1024):
        pil = pil.resize((1024, 1024), Image.Resampling.LANCZOS)
    gt_rgba = np.asarray(pil, dtype=np.uint8)
    h, w = gt_rgba.shape[:2]

    # Place a large 280x96 Chinese supplier watermark crossing both product edge and studio backdrop
    x0, y0, bw, bh = 540, 608, 280, 96
    mask = np.zeros((h, w), dtype=np.uint8)
    mask[y0 : y0 + bh, x0 : x0 + bw] = 1

    corrupted = pil.copy()
    draw = ImageDraw.Draw(corrupted)
    draw.rectangle([x0, y0, x0 + bw - 1, y0 + bh - 1], fill=(228, 42, 42, 255))
    draw.rectangle([x0 + 4, y0 + 4, x0 + bw - 5, y0 + bh - 5], outline=(255, 232, 120, 255), width=3)
    draw.text((x0 + 18, y0 + 14), "厂家直销 盗图必究", fill=(255, 255, 255, 255), font=load_font(28, cjk=True))
    draw.text((x0 + 22, y0 + 54), "微信同号 138-0013-8000", fill=(255, 240, 170, 255), font=load_font(20, cjk=True))
    return "3. Real CIKR Product (280x96 CJK)", gt_rgba, np.asarray(corrupted, dtype=np.uint8), mask


def build_case4_corner_watermarks():
    """Case 4: 1024x1024 studio backdrop + product with 3 small scattered corner watermarks."""
    rng = np.random.default_rng(404)
    h = w = 1024
    y, x = np.mgrid[0:h, 0:w].astype(np.float32)

    # Clean light studio radial vignette + fine natural camera grain
    dist = np.sqrt(np.power((x - w * 0.5) / (w * 0.65), 2.0) + np.power((y - h * 0.45) / (h * 0.65), 2.0))
    vig = np.clip(1.0 - 0.14 * dist * dist, 0.78, 1.0)
    grain = rng.normal(0.0, 1.4, size=(h, w)).astype(np.float32)
    r = np.clip(242.0 * vig + grain, 0, 255)
    g = np.clip(244.0 * vig + grain, 0, 255)
    b = np.clip(248.0 * vig + grain, 0, 255)

    # Central dark product silhouette so global context matches real e-commerce shots
    prod = ((np.abs(x - 512) < 190) & (np.abs(y - 512) < 250))
    prod_val = 46.0 + 38.0 * np.cos((x - 512) / 190.0 * np.pi * 0.5)
    r = np.where(prod, prod_val, r)
    g = np.where(prod, prod_val * 1.02, g)
    b = np.where(prod, prod_val * 1.06, b)
    gt_rgba = np.stack([r, g, b, np.full((h, w), 255.0)], axis=-1).astype(np.uint8)

    boxes = [
        (28, 24, 96, 36, "SHOP ID"),
        (892, 26, 102, 36, "HD 4K"),
        (874, 956, 118, 40, "1688.COM"),
    ]
    mask = np.zeros((h, w), dtype=np.uint8)
    corrupted = Image.fromarray(gt_rgba.copy(), mode="RGBA")
    draw = ImageDraw.Draw(corrupted)
    f = load_font(18)
    for bx, by, bw, bh, txt in boxes:
        mask[by : by + bh, bx : bx + bw] = 1
        draw.rectangle([bx, by, bx + bw - 1, by + bh - 1], fill=(45, 52, 68, 255))
        draw.text((bx + 8, by + 8), txt, fill=(255, 255, 255, 255), font=f)

    return "4. Corner Watermarks (3x small)", gt_rgba, np.asarray(corrupted, dtype=np.uint8), mask


def compute_metrics(gt_rgba: np.ndarray, out_rgba: np.ndarray, mask: np.ndarray):
    mask_bin = mask > 0
    gt_rgb = gt_rgba[:, :, :3].astype(np.float32)
    out_rgb = out_rgba[:, :, :3].astype(np.float32)

    diff_masked = np.abs(out_rgb[mask_bin] - gt_rgb[mask_bin])
    mae = float(diff_masked.mean())
    mse = float(np.mean(np.square(out_rgb[mask_bin] - gt_rgb[mask_bin])))
    psnr = 99.99 if mse <= 1e-9 else float(10.0 * math.log10((255.0 * 255.0) / mse))

    # Signed channel bias inside mask (sanity check against color inversion / shift)
    ch_bias = (out_rgb[mask_bin] - gt_rgb[mask_bin]).mean(axis=0)

    # Boundary seam error: edge jump continuity across all 4-connected border pairs (inside vs outside)
    seam_errs = []
    # Horizontal borders: (x, x+1) where mask differs
    h_edge = mask_bin[:, :-1] != mask_bin[:, 1:]
    if np.any(h_edge):
        pred_jump = out_rgb[:, 1:, :][h_edge] - out_rgb[:, :-1, :][h_edge]
        gt_jump = gt_rgb[:, 1:, :][h_edge] - gt_rgb[:, :-1, :][h_edge]
        seam_errs.append(np.abs(pred_jump - gt_jump))
    # Vertical borders: (y, y+1) where mask differs
    v_edge = mask_bin[:-1, :] != mask_bin[1:, :]
    if np.any(v_edge):
        pred_jump = out_rgb[1:, :, :][v_edge] - out_rgb[:-1, :, :][v_edge]
        gt_jump = gt_rgb[1:, :, :][v_edge] - gt_rgb[:-1, :, :][v_edge]
        seam_errs.append(np.abs(pred_jump - gt_jump))
    seam_err = float(np.concatenate(seam_errs, axis=0).mean()) if seam_errs else 0.0

    # Unmasked max diff across full RGBA (MUST be 0)
    unmasked_diff = int(
        np.abs(out_rgba[~mask_bin].astype(np.int32) - gt_rgba[~mask_bin].astype(np.int32)).max()
    )
    alpha_diff = int(
        np.abs(out_rgba[:, :, 3].astype(np.int32) - gt_rgba[:, :, 3].astype(np.int32)).max()
    )
    return {
        "mae": round(mae, 2),
        "psnr": round(psnr, 2),
        "seam_err": round(seam_err, 2),
        "unmasked_max_diff": unmasked_diff,
        "alpha_max_diff": alpha_diff,
        "rgb_bias": [round(float(c), 2) for c in ch_bias],
    }


_NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def wait_health(base_url: str, timeout_s: float = 20.0):
    deadline = time.perf_counter() + timeout_s
    last_err = None
    while time.perf_counter() < deadline:
        try:
            with _NO_PROXY_OPENER.open(f"{base_url}/health", timeout=3) as resp:
                if resp.status == 200:
                    return json.loads(resp.read().decode("utf-8"))
        except Exception as exc:
            last_err = exc
            time.sleep(0.25)
    raise RuntimeError(f"Sidecar health check timed out: {last_err}")


def call_inpaint(base_url: str, rgba: np.ndarray, mask: np.ndarray, engine: str, max_side: int = 1024):
    h, w = rgba.shape[:2]
    payload = json.dumps(
        {
            "width": w,
            "height": h,
            "rgbaBase64": base64.b64encode(rgba.tobytes()).decode("ascii"),
            "maskBase64": base64.b64encode(mask.tobytes()).decode("ascii"),
            "engine": engine,
            "max_side": max_side,
            "feather": 3,
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        f"{base_url}/v1/inpaint",
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    t0 = time.perf_counter()
    with _NO_PROXY_OPENER.open(req, timeout=60) as resp:
        raw = resp.read()
        client_ms = (time.perf_counter() - t0) * 1000.0
        headers = {k.lower(): v for k, v in resp.headers.items()}
    out = np.frombuffer(raw, dtype=np.uint8).reshape((h, w, 4)).copy()
    return out, {
        "provider": headers.get("x-provider", ""),
        "model": headers.get("x-model", ""),
        "infer_ms": float(headers.get("x-infer-ms", "0")),
        "server_ms": float(headers.get("x-time-ms", headers.get("x-elapsed-ms", "0"))),
        "client_ms": round(client_ms, 1),
    }


def render_comparison_sheet(rows, out_path: Path):
    tile = 360
    pad = 14
    header_h = 54
    row_label_h = 34
    col_titles = [
        "Ground Truth",
        "Masked Input",
        "MI-GAN 512px (CUDA ORT)",
        "Big-LaMa FFC (PyTorch CUDA)",
    ]
    cols = 4
    sheet_w = pad + cols * (tile + pad)
    sheet_h = header_h + len(rows) * (row_label_h + tile + pad) + pad

    canvas = Image.new("RGB", (sheet_w, sheet_h), (18, 20, 26))
    draw = ImageDraw.Draw(canvas)
    title_font = load_font(20)
    sub_font = load_font(14)
    badge_font = load_font(13)

    for ci, col_title in enumerate(col_titles):
        cx = pad + ci * (tile + pad)
        draw.text((cx + 6, 16), col_title, fill=(235, 240, 248), font=title_font)

    for ri, row in enumerate(rows):
        ry = header_h + ri * (row_label_h + tile + pad)
        draw.text((pad + 4, ry + 6), row["name"], fill=(140, 210, 255), font=sub_font)
        ty = ry + row_label_h

        # Visualize masked input with subtle red mask outline so hole region is obvious
        mask_bin = row["mask"] > 0
        vis_in = row["corrupted"][:, :, :3].copy()
        border = (
            mask_bin
            & (
                ~np.roll(mask_bin, 1, axis=0)
                | ~np.roll(mask_bin, -1, axis=0)
                | ~np.roll(mask_bin, 1, axis=1)
                | ~np.roll(mask_bin, -1, axis=1)
            )
        )
        vis_in[border] = [255, 64, 64]

        panels = [
            (row["gt"][:, :, :3], "Reference GT (1024x1024)"),
            (vis_in, f"Masked px: {int(mask_bin.sum()):,}"),
            (
                row["migan_out"][:, :, :3],
                f"MAE {row['migan']['mae']:.2f} | PSNR {row['migan']['psnr']:.1f}dB | "
                f"Seam {row['migan']['seam_err']:.2f} | {row['migan']['infer_ms']:.0f}ms",
            ),
            (
                row["lama_out"][:, :, :3],
                f"MAE {row['lama']['mae']:.2f} | PSNR {row['lama']['psnr']:.1f}dB | "
                f"Seam {row['lama']['seam_err']:.2f} | {row['lama']['infer_ms']:.0f}ms",
            ),
        ]

        for ci, (arr, caption) in enumerate(panels):
            cx = pad + ci * (tile + pad)
            thumb = Image.fromarray(arr, mode="RGB").resize(
                (tile, tile), Image.Resampling.LANCZOS
            )
            canvas.paste(thumb, (cx, ty))
            draw.rectangle([cx, ty + tile - 24, cx + tile, ty + tile], fill=(12, 14, 18))
            color = (140, 255, 175) if ci == 3 else (225, 230, 238)
            draw.text((cx + 6, ty + tile - 20), caption, fill=color, font=badge_font)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(out_path, format="PNG")
    print(f"\nSaved comparison sheet: {out_path} ({sheet_w}x{sheet_h})", flush=True)


def main():
    parser = argparse.ArgumentParser(description="Benchmark Big-LaMa vs MI-GAN on RTX 3090")
    parser.add_argument("--port", type=int, default=7866)
    parser.add_argument("--models-dir", default=r"E:\codexproj\Pic\models")
    parser.add_argument(
        "--cikr-image",
        default=r"E:\codexproj\Pic\output\style-templates\template-A-info-1024.jpg",
    )
    parser.add_argument(
        "--out-image",
        default=r"E:\codexproj\Pic\output\lama-vs-migan-compare.png",
    )
    parser.add_argument("--runs", type=int, default=3)
    args = parser.parse_args()

    sidecar_script = Path(__file__).resolve().parent / "gpu-sidecar.py"
    base_url = f"http://127.0.0.1:{args.port}"

    proc = subprocess.Popen(
        [
            sys.executable,
            str(sidecar_script),
            "--host",
            "127.0.0.1",
            "--port",
            str(args.port),
            "--models-dir",
            str(args.models_dir),
        ],
        stdout=sys.stdout,
        stderr=sys.stderr,
    )

    try:
        health = wait_health(base_url, timeout_s=25.0)
        print("\n=== /health ===", flush=True)
        print(json.dumps(health, indent=2, ensure_ascii=False), flush=True)
        assert "inpaint" in health.get("capabilities", []), "inpaint capability missing"
        assert health.get("models", {}).get("inpaint") == "big-lama", "expected big-lama primary"
        assert "big-lama" in health.get("engines", {}).get("inpaint", []), "big-lama missing in engines"
        assert "migan" in health.get("engines", {}).get("inpaint", []), "migan missing in engines"

        cases = [
            build_case1_diamond_knurling(),
            build_case2_brushed_metal_bevel(),
            build_case3_real_cikr_product(Path(args.cikr_image)),
            build_case4_corner_watermarks(),
        ]

        # Warm up both engines on a 1024x1024 image so latency measurements are honest warm GPU timings
        print("\nWarming up MI-GAN and Big-LaMa engines on RTX 3090...", flush=True)
        _, warm_corrupted, warm_mask = cases[0][1], cases[0][2], cases[0][3]
        _, m_meta = call_inpaint(base_url, warm_corrupted, warm_mask, engine="migan")
        _, l_meta = call_inpaint(base_url, warm_corrupted, warm_mask, engine="big-lama")
        print(f"  Warmup MI-GAN:   {m_meta}", flush=True)
        print(f"  Warmup Big-LaMa: {l_meta}", flush=True)

        # Also test engine="auto" once to verify default routing selects Big-LaMa
        _, auto_meta = call_inpaint(base_url, warm_corrupted, warm_mask, engine="auto")
        print(f"  Auto routing:    {auto_meta}", flush=True)
        assert auto_meta["model"] == "big-lama", f"expected auto -> big-lama, got {auto_meta}"

        rows = []
        summary = []
        for name, gt_rgba, corrupted_rgba, mask in cases:
            row = {
                "name": name,
                "gt": gt_rgba,
                "corrupted": corrupted_rgba,
                "mask": mask,
            }
            for eng_key, eng_name in (("migan", "migan"), ("lama", "big-lama")):
                infer_times = []
                server_times = []
                client_times = []
                out_rgba = None
                meta = None
                for _ in range(max(1, args.runs)):
                    out_rgba, meta = call_inpaint(
                        base_url, corrupted_rgba, mask, engine=eng_name, max_side=1024
                    )
                    infer_times.append(meta["infer_ms"])
                    server_times.append(meta["server_ms"])
                    client_times.append(meta["client_ms"])
                metrics = compute_metrics(gt_rgba, out_rgba, mask)
                metrics["infer_ms"] = round(statistics.median(infer_times), 1)
                metrics["server_ms"] = round(statistics.median(server_times), 1)
                metrics["client_ms"] = round(statistics.median(client_times), 1)
                metrics["provider"] = meta["provider"]
                metrics["model"] = meta["model"]
                assert metrics["unmasked_max_diff"] == 0, (
                    f"Unmasked diff != 0 on {name} / {eng_name}: {metrics['unmasked_max_diff']}"
                )
                assert metrics["alpha_max_diff"] == 0, (
                    f"Alpha diff != 0 on {name} / {eng_name}: {metrics['alpha_max_diff']}"
                )
                row[f"{eng_key}_out"] = out_rgba
                row[eng_key] = metrics

            rows.append(row)
            summary.append(
                {
                    "case": name,
                    "masked_pixels": int((mask > 0).sum()),
                    "migan": row["migan"],
                    "big_lama": row["lama"],
                }
            )

        print("\n=== BENCHMARK RESULTS (1024x1024, warm median of 3 runs) ===", flush=True)
        print(json.dumps(summary, indent=2, ensure_ascii=False), flush=True)
        render_comparison_sheet(rows, Path(args.out_image))
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
            proc.wait(timeout=3)


if __name__ == "__main__":
    main()
