"""Render the page background: a runway at night with its lights out of focus, one image per theme.

Only needed to change the artwork. Requires numpy and pillow, which the app itself does not use:
    python tools/render_airfield.py
"""
from pathlib import Path

import numpy as np
from PIL import Image

OUT = Path(__file__).resolve().parent.parent / "frontend" / "art"
W, H = 1920, 1200
HORIZON = 0.36
VANISH = 0.40
RNG = np.random.default_rng(11)

WHITE, AMBER, GREEN = (255, 236, 206), (255, 166, 38), (176, 255, 40)
BLUE, RED, CYAN, VIOLET = (40, 120, 255), (255, 52, 40), (30, 226, 232), (206, 92, 220)


def project(x, z):
    """Ground position (metres across, metres ahead) to screen position and scale."""
    scale = 26 / z
    return (VANISH + x * scale / 62) * W, (HORIZON + scale * 0.34) * H, scale


def add_disc(image, x, y, radius, colour, strength):
    """A defocused point of light: a flat disc with a slightly brighter rim and a soft edge."""
    reach = int(radius * 1.3) + 3
    x0, x1, y0, y1 = max(0, int(x) - reach), min(W, int(x) + reach), max(0, int(y) - reach), min(H, int(y) + reach)
    if x0 >= x1 or y0 >= y1:
        return
    yy, xx = np.mgrid[y0:y1, x0:x1].astype(np.float32)
    d = np.hypot(xx - x, yy - y) / radius
    soft = max(0.05, 1.5 / radius)
    disc = np.clip((1 - d) / soft + 0.5, 0, 1) * (0.62 + 0.38 * np.clip(d, 0, 1) ** 5)
    image[y0:y1, x0:x1] += disc[..., None] * np.array(colour, np.float32) * strength


def add_glow(image, x, y, rx, ry, colour, strength):
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    d = ((xx / W - x) / rx) ** 2 + ((yy / H - y) / ry) ** 2
    image += np.exp(-d)[..., None] * np.array(colour, np.float32) * strength


def lights():
    """Every light as (across, ahead, colour, brightness)."""
    for z in np.geomspace(24, 900, 30):
        yield 0, z, WHITE if z < 500 else RED, 0.75
        for side in (-23, 23):
            yield side, z * 1.02, WHITE if z < 330 else AMBER, 0.9
    for x in np.linspace(-21, 21, 13):
        yield x, 46, GREEN, 0.85
    for z in np.geomspace(20, 700, 26):
        yield 52, z, BLUE, 1.0
        yield 74, z * 1.05, BLUE, 0.9
        yield 63, z * 0.98, GREEN, 0.5
        yield -66, z * 1.03, BLUE, 0.8
    for i, colour in enumerate((WHITE, WHITE, RED, RED)):
        yield -34 - i * 4, 92, colour, 1.4


def render():
    image = np.zeros((H, W, 3), np.float32)
    # Light scattered by haze. These set the colour seen through the glass.
    add_glow(image, 0.27, 0.02, 0.13, 0.46, GREEN, 0.40)
    add_glow(image, 0.30, 0.56, 0.17, 0.30, CYAN, 0.25)
    add_glow(image, 0.58, 0.98, 0.22, 0.32, VIOLET, 0.30)
    add_glow(image, 0.99, 0.62, 0.17, 0.42, AMBER, 0.34)
    add_glow(image, 0.74, 0.16, 0.20, 0.22, BLUE, 0.16)
    # Terminal and town lights along the horizon.
    for _ in range(120):
        x, y = RNG.uniform(0, W), HORIZON * H + RNG.normal(-6, 9)
        colour = (WHITE, AMBER, AMBER, CYAN, RED)[RNG.integers(5)]
        add_disc(image, x, y, RNG.uniform(4, 11), colour, RNG.uniform(0.08, 0.34))
    for across, ahead, colour, brightness in lights():
        x, y, scale = project(across, ahead)
        radius = 5 + 34 * min(scale, 1.3)
        add_disc(image, x, y, radius, colour, brightness * 0.42 / (1 + 1.1 * scale))
    return image


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    light = render()
    grain = RNG.normal(0, 1.6, (H, W, 1))
    night = np.array((9, 9, 11), np.float32) + 255 * (1 - np.exp(-light / 210))
    level = 1 - np.exp(-light / 300)
    # By day the same lights tint a pale haze instead of adding to black.
    day = np.array((226, 229, 232), np.float32) * (1 - 0.55 * (level.max(axis=-1, keepdims=True) - level)) + 26 * level
    for name, picture in (("night", night), ("day", day)):
        pixels = np.clip(picture + grain, 0, 255).astype(np.uint8)
        Image.fromarray(pixels).save(OUT / f"airfield-{name}.webp", quality=84, method=5)


if __name__ == "__main__":
    main()
