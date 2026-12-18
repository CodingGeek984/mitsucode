#!/usr/bin/env python3
"""
Generates packages/core/src/mitsu/katana-asset.generated.ts from assets/katana-ref.webp.

Pipeline:
1. Load assets/katana-ref.webp (16:9 reference engraving).
2. Clean baked-in legacy UI chrome (top bar, bottom-right tag, old input box,
   logo text with 2px dilation, and hint row under the input box) without cutting the blade.
3. Extract a 640x360 two-channel [lum, red] map strictly via MAX-pooling so
   fine engraving lines (tsuka diamonds, tsuba, hamon, saya, sakura petals) stay crisp.
4. Pack deterministically with gzip + base64 into a pure TypeScript module.
"""

from __future__ import annotations

import base64
import gzip
import math
from pathlib import Path
from PIL import Image, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
SRC_IMAGE = ROOT / "assets" / "katana-ref.webp"
OUT_TS = ROOT / "packages" / "core" / "src" / "mitsu" / "katana-asset.generated.ts"

TARGET_W = 640
TARGET_H = 360


def build() -> None:
    if not SRC_IMAGE.exists():
        raise FileNotFoundError(f"Missing katana reference image: {SRC_IMAGE}")

    im = Image.open(SRC_IMAGE).convert("RGB")
    w, h = im.size
    rgb = im.tobytes()

    lum = bytearray(w * h)
    red = bytearray(w * h)

    for i in range(w * h):
        r = rgb[i * 3]
        g = rgb[i * 3 + 1]
        b = rgb[i * 3 + 2]
        l_val = int(round(0.299 * r + 0.587 * g + 0.114 * b))
        r_diff = r - (g if g > b else b)
        lum[i] = 255 if l_val > 255 else l_val
        if r >= 38 and r_diff >= 10:
            boosted = int(round(r_diff * 2.8))
            red[i] = 255 if boosted > 255 else boosted
        else:
            red[i] = 0

    def clear_rect(x0f: float, y0f: float, x1f: float, y1f: float) -> None:
        x0 = max(0, int(math.floor(x0f * w)))
        y0 = max(0, int(math.floor(y0f * h)))
        x1 = min(w, int(math.ceil(x1f * w)))
        y1 = min(h, int(math.ceil(y1f * h)))
        for y in range(y0, y1):
            row = y * w
            for x in range(x0, x1):
                lum[row + x] = 0
                red[row + x] = 0

    # 1. Top bar (y: 0..0.05)
    clear_rect(0.0, 0.0, 1.0, 0.05)

    # 2. Bottom-right tag (y: 0.92..1.0, x: 0.88..1.0)
    clear_rect(0.88, 0.92, 1.0, 1.0)

    # 3. Old prompt input box (x: 0.29..0.71, y: 0.52..0.635)
    clear_rect(0.29, 0.52, 0.71, 0.635)

    # 4. Bright red/white legacy logo text inside x: 0.32..0.68, y: 0.365..0.495
    #    Only text pixels, dilated by 2px (MaxFilter(5)), so the blade behind is preserved.
    lx0 = max(0, int(math.floor(0.32 * w)))
    ly0 = max(0, int(math.floor(0.365 * h)))
    lx1 = min(w, int(math.ceil(0.68 * w)))
    ly1 = min(h, int(math.ceil(0.495 * h)))
    lw = lx1 - lx0
    lh = ly1 - ly0
    logo_mask = Image.new("L", (lw, lh), 0)
    logo_px = logo_mask.load()
    for y in range(lh):
        row = (ly0 + y) * w
        for x in range(lw):
            idx = row + lx0 + x
            l_val = lum[idx]
            r_dom = red[idx]
            # Bright white/silver logo glyphs or bright red logo glyphs
            if l_val > 110 or r_dom > 55:
                logo_px[x, y] = 255
    logo_mask = logo_mask.filter(ImageFilter.MaxFilter(5))  # 2px radius dilation
    logo_px = logo_mask.load()
    for y in range(lh):
        row = (ly0 + y) * w
        for x in range(lw):
            if logo_px[x, y]:
                lum[row + lx0 + x] = 0
                red[row + lx0 + x] = 0

    # 5. Hint line below old input box (x: 0.29..0.71, y: 0.633..0.668), bright text only (lum > 95)
    hx0 = max(0, int(math.floor(0.29 * w)))
    hy0 = max(0, int(math.floor(0.633 * h)))
    hx1 = min(w, int(math.ceil(0.71 * w)))
    hy1 = min(h, int(math.ceil(0.668 * h)))
    for y in range(hy0, hy1):
        row = y * w
        for x in range(hx0, hx1):
            idx = row + x
            if lum[idx] > 95:
                lum[idx] = 0
                red[idx] = 0

    # 6. MAX-pooling down to 640x360 (interleaved [lum, red])
    out = bytearray(TARGET_W * TARGET_H * 2)
    x_ranges = [
        (int(math.floor(tx * w / TARGET_W)), min(w, max(int(math.floor(tx * w / TARGET_W)) + 1, int(math.ceil((tx + 1) * w / TARGET_W)))))
        for tx in range(TARGET_W)
    ]
    y_ranges = [
        (int(math.floor(ty * h / TARGET_H)), min(h, max(int(math.floor(ty * h / TARGET_H)) + 1, int(math.ceil((ty + 1) * h / TARGET_H)))))
        for ty in range(TARGET_H)
    ]

    for ty, (sy0, sy1) in enumerate(y_ranges):
        out_row = ty * TARGET_W * 2
        for tx, (sx0, sx1) in enumerate(x_ranges):
            max_l = 0
            max_r = 0
            for sy in range(sy0, sy1):
                row = sy * w
                for sx in range(sx0, sx1):
                    idx = row + sx
                    lv = lum[idx]
                    if lv > max_l:
                        max_l = lv
                    rv = red[idx]
                    if rv > max_r:
                        max_r = rv
            out[out_row + tx * 2] = max_l
            out[out_row + tx * 2 + 1] = max_r

    compressed = gzip.compress(bytes(out), compresslevel=9, mtime=0)
    b64 = base64.b64encode(compressed).decode("ascii")

    chunk_size = 120
    chunks = [b64[i : i + chunk_size] for i in range(0, len(b64), chunk_size)]
    lines = [
        "// Auto-generated by scripts/build-katana-asset.py from assets/katana-ref.webp.",
        "// Do not edit manually.",
        "",
        'import { gunzipSync } from "node:zlib"',
        "",
        f"export const KATANA_ASSET_WIDTH = {TARGET_W}",
        f"export const KATANA_ASSET_HEIGHT = {TARGET_H}",
        "",
        "const KATANA_GZIP_BASE64 =",
    ]
    for idx, chunk in enumerate(chunks):
        prefix = "  " if idx == 0 else "  + "
        lines.append(f'{prefix}"{chunk}"')

    lines.extend(
        [
            "",
            "let cachedData: Uint8Array | undefined",
            "",
            "/**",
            " * Decodes the 640x360 interleaved [lum, red] katana engraving map once per process.",
            " */",
            "export function getKatanaAsset(): Uint8Array {",
            "  if (cachedData) return cachedData",
            '  const compressed = Buffer.from(KATANA_GZIP_BASE64, "base64")',
            "  const raw = gunzipSync(compressed)",
            "  cachedData = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)",
            "  return cachedData",
            "}",
            "",
        ]
    )

    OUT_TS.write_text("\n".join(lines), encoding="utf-8")
    print(
        f"Generated {OUT_TS.relative_to(ROOT)}: "
        f"{TARGET_W}x{TARGET_H}x2 ({len(out)} raw bytes -> {len(compressed)} gzip bytes, {len(b64)} b64 chars)"
    )


if __name__ == "__main__":
    build()
