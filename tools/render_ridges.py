"""Render the page background: stacked contour ridges rising out of fog, one image per theme.

Only needed to change the artwork. Requires numpy and pillow, which the app itself does not use:
    python tools/render_ridges.py
"""
from pathlib import Path

import numpy as np
from PIL import Image

OUT = Path(__file__).resolve().parent.parent / "frontend" / "art"
W, H = 2400, 1500
X = np.linspace(0, 1, W)
YY, XX = np.mgrid[0:H, 0:W].astype(np.float32)
YY /= H
XX /= W

THEMES = {
    "dark": {
        "fog_top": (70, 82, 98), "fog_bottom": (40, 47, 59), "body": (19, 19, 24), "lift": (36, 36, 44),
        "edge": (92, 95, 108), "shadow": 0.62,
    },
    "light": {
        "fog_top": (199, 207, 217), "fog_bottom": (222, 227, 233), "body": (226, 229, 234), "lift": (247, 248, 250),
        "edge": (255, 255, 255), "shadow": 0.2,
    },
}


def bump(x, centre, left, right):
    """A smooth hill with different slopes on each side."""
    width = np.where(x < centre, left, right)
    return np.exp(-(((x - centre) / width) ** 2))


# Each ridge: crest height as a function of x (0 is the top of the image), then how its layers step
# down and sideways, how many there are, how quickly they sink into fog, and overall haze.
RIDGES = [
    dict(crest=lambda x: 0.52 - 0.40 * bump(x, 0.95, 0.17, 0.4), step=0.028, drift=0.010, count=20, sink=0.30, haze=0.72),
    dict(crest=lambda x: 0.44 - 0.50 * bump(x, 0.20, 0.5, 0.19) - 0.30 * bump(x, 0.60, 0.14, 0.17) + 0.10 * x,
         step=0.031, drift=-0.012, count=22, sink=0.50, haze=0.04),
    dict(crest=lambda x: 1.02 - 0.64 * bump(x, 0.775, 0.17, 0.105), step=0.030, drift=-0.011, count=24, sink=0.52, haze=0.05),
    dict(crest=lambda x: 1.06 - 0.31 * bump(x, 0.20, 0.27, 0.17), step=0.027, drift=0.009, count=14, sink=0.75, haze=0.0),
    dict(crest=lambda x: 1.08 - 0.52 * bump(x, 1.06, 0.13, 0.2) - 0.2 * bump(x, 0.8, 0.09, 0.1),
         step=0.026, drift=0.007, count=16, sink=0.8, haze=0.0),
]


def render(theme):
    colour = {k: np.array(v, np.float32) for k, v in theme.items() if isinstance(v, tuple)}
    fog = colour["fog_top"] + (colour["fog_bottom"] - colour["fog_top"]) * np.clip(YY * 1.1, 0, 1)[..., None]
    image = fog.copy()
    for ridge in RIDGES:
        top = ridge["crest"](X)
        for i in range(ridge["count"]):
            t = i / ridge["count"]
            sway = 0.010 * np.sin(X * 7 + i * 0.33) * t
            line = ridge["crest"](X + ridge["drift"] * i) + ridge["step"] * i * (1 + 0.5 * t) + sway
            line = np.maximum(line, top + 0.0015 * i)
            slope = np.gradient(line * H)
            depth = (YY * H - (line * H)[None, :]) / np.sqrt(1 + slope**2)[None, :]
            below = YY - line[None, :]
            sunk = np.clip((YY - top[None, :]) / ridge["sink"], 0, 1)
            veil = ridge["haze"] + (1 - ridge["haze"]) * sunk**2.2
            # Each sheet throws a soft shadow on the one behind it.
            cast = theme["shadow"] * np.exp(np.minimum(depth, 0) / 13) * (depth < 0.5) * (1 - veil) * (i > 0)
            image *= (1 - cast)[..., None]
            light = np.clip(below / 0.06, 0, 1)[..., None]
            sheet = colour["body"] + (colour["lift"] - colour["body"]) * light
            rim = np.exp(-np.maximum(depth, 0) / 1.5) * (0.35 + 0.65 / (1 + (slope[None, :] * 0.8) ** 2))
            sheet = sheet + (colour["edge"] - sheet) * rim[..., None]
            sheet = sheet + (fog - sheet) * veil[..., None]
            cover = np.clip(depth + 0.5, 0, 1)[..., None]
            image += (sheet - image) * cover
    return image


def main():
    OUT.mkdir(exist_ok=True)
    noise = np.random.default_rng(7)
    for name, theme in THEMES.items():
        # A little grain stops the fog from banding.
        pixels = render(theme) + noise.normal(0, 1.6, (H, W, 1))
        Image.fromarray(np.clip(pixels, 0, 255).astype(np.uint8)).save(OUT / f"ridges-{name}.webp", quality=82, method=6)


if __name__ == "__main__":
    main()
