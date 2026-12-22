"""Render the page background: light refracted through folded glass, one image per theme.

Only needed to change the artwork. Requires numpy and pillow, which the app itself does not use:
    python tools/render_glass.py
"""
from pathlib import Path

import numpy as np
from PIL import Image

OUT = Path(__file__).resolve().parent.parent / "frontend" / "art"
W, H = 2400, 1500
YY, XX = np.mgrid[0:H, 0:W].astype(np.float32)
YY = YY / H
XX = XX / W * (W / H)

# Colour ramps from shadow to highlight, as (position, rgb).
THEMES = {
    "dark": [(0, (2, 6, 7)), (0.22, (3, 24, 25)), (0.5, (12, 74, 68)), (0.78, (70, 156, 138)), (1, (206, 240, 228))],
    "light": [(0, (188, 203, 199)), (0.25, (204, 217, 213)), (0.55, (222, 232, 228)), (0.8, (240, 246, 243)), (1, (255, 255, 255))],
}

# Folds: position across the beam, bright-side width, dark-side width, strength, centre along the beam, length.
FOLDS = [
    (0.06, 0.200, 0.010, 0.42, 0.10, 0.55),
    (0.30, 0.120, 0.006, 0.62, -0.45, 0.50),
    (0.47, 0.055, 0.004, 0.55, 0.15, 0.42),
    (0.66, 0.240, 0.012, 0.66, -0.30, 0.46),
    (0.71, 0.030, 0.003, 0.50, -0.55, 0.36),
    (0.98, 0.160, 0.007, 0.48, 0.30, 0.50),
    (1.22, 0.090, 0.005, 0.70, -0.20, 0.44),
    (1.30, 0.260, 0.010, 0.38, 0.25, 0.60),
    (1.58, 0.140, 0.006, 0.60, -0.50, 0.55),
    (1.86, 0.200, 0.009, 0.52, 0.05, 0.50),
]


def light(shift=0.0):
    angle = np.radians(27)
    across = XX * np.cos(angle) + YY * np.sin(angle) - 0.12
    along = -XX * np.sin(angle) + YY * np.cos(angle)
    across = across + 0.060 * np.sin(along * 3.1 + XX * 1.3) + 0.022 * np.sin(along * 7.3 - XX * 2.2 + 1.0) + shift
    total = np.zeros_like(XX)
    for position, soft, sharp, strength, centre, length in FOLDS:
        d = across - position - 0.05 * np.sin(along * 2.2 + position * 9)
        profile = np.where(d < 0, np.exp(-np.abs(d) / soft), np.exp(-((d / sharp) ** 2)))
        ripple = 1 + 0.16 * np.sin(d * 150 + along * 5) * np.exp(-np.abs(d) / 0.06)
        total += strength * profile * ripple * np.exp(-(((along - centre) / length) ** 2))
    return total


def tone(value, stops):
    positions = [p for p, _ in stops]
    return np.stack([np.interp(value, positions, [c[i] for _, c in stops]) for i in range(3)], axis=-1)


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    # A slightly different refraction per channel gives the sharp edges their colour fringe.
    channels = [1 - np.exp(-2.0 * light(shift)) for shift in (-0.0035, 0.0, 0.0035)]
    grain = np.random.default_rng(7).normal(0, 1.3, (H, W, 1))
    for name, stops in THEMES.items():
        image = np.stack([tone(channel, stops)[..., i] for i, channel in enumerate(channels)], axis=-1)
        pixels = np.clip(image + grain, 0, 255).astype(np.uint8)
        Image.fromarray(pixels).save(OUT / f"glass-{name}.webp", quality=82, method=6)


if __name__ == "__main__":
    main()
