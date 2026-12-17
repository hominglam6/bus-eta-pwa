#!/usr/bin/env python3
"""Generate PWA icons (red rounded square, white bus) with Pillow."""
import os
from PIL import Image, ImageDraw

RED = (217, 35, 46, 255)
WHITE = (255, 255, 255, 255)
DARK = (60, 60, 60, 255)


def draw_bus(size, pad_ratio):
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([0, 0, size - 1, size - 1], radius=size * 0.18, fill=RED)
    p = size * pad_ratio
    x0, y0, x1, y1 = p, p * 1.15, size - p, size - p * 1.35
    # bus body
    d.rounded_rectangle([x0, y0, x1, y1], radius=size * 0.07, fill=WHITE)
    # windshield
    d.rounded_rectangle(
        [x0 + size * 0.05, y0 + size * 0.05, x1 - size * 0.05, y0 + (y1 - y0) * 0.42],
        radius=size * 0.04, fill=RED)
    # route sign
    d.rectangle([x0 + size * 0.05, y0 + (y1 - y0) * 0.52,
                 x1 - size * 0.05, y0 + (y1 - y0) * 0.62], fill=RED)
    # headlights
    r = size * 0.045
    for cx in (x0 + size * 0.11, x1 - size * 0.11):
        cy = y1 - size * 0.11
        d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=DARK)
    # wheels
    wr = size * 0.075
    for cx in (x0 + size * 0.16, x1 - size * 0.16):
        cy = y1 + size * 0.02
        d.ellipse([cx - wr, cy - wr, cx + wr, cy + wr], fill=DARK)
    return img


def main():
    out = os.path.join(os.path.dirname(__file__), "..", "icons")
    os.makedirs(out, exist_ok=True)
    draw_bus(192, 0.14).save(os.path.join(out, "icon-192.png"))
    draw_bus(512, 0.14).save(os.path.join(out, "icon-512.png"))
    draw_bus(512, 0.22).save(os.path.join(out, "icon-maskable-512.png"))
    print("icons written to", out)


if __name__ == "__main__":
    main()
