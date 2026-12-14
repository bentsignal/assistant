"""Draws Vera's app icon, resources/windows/assistant.ico, in Hex's style: the
dark rounded tile of hex.ico with Vera's mark (three nested, rounded,
downward triangles, a "V" built the way Hex's nested hexagons are) in
white. Small sizes keep two levels so the mark stays legible. The tray
draws the same mark at runtime (src/assistant/icon.rs). Also draws the
iPhone approver's icon (light, dark and tinted) and the mark the app shows
on its screens (a template image) into assistant/ios.

    python scripts/assistant-icon.py
"""

import math
import pathlib

import numpy as np
from PIL import Image

ROOT = pathlib.Path(__file__).resolve().parent.parent


def sd_polygon(x, y, vertices):
    d = (x - vertices[0][0]) ** 2 + (y - vertices[0][1]) ** 2
    s = np.ones_like(x)
    j = len(vertices) - 1
    for i in range(len(vertices)):
        ex, ey = vertices[j][0] - vertices[i][0], vertices[j][1] - vertices[i][1]
        wx, wy = x - vertices[i][0], y - vertices[i][1]
        t = np.clip((wx * ex + wy * ey) / (ex * ex + ey * ey), 0, 1)
        bx, by = wx - ex * t, wy - ey * t
        d = np.minimum(d, bx * bx + by * by)
        c1 = y >= vertices[i][1]
        c2 = y < vertices[j][1]
        c3 = ex * wy > ey * wx
        s = np.where((c1 & c2 & c3) | (~c1 & ~c2 & ~c3), -s, s)
        j = i
    return s * np.sqrt(d)


def triangle(radius, cy):
    """Points down, circumradius `radius`, centroid (0, cy), y down."""
    c = math.cos(math.radians(30))
    return [(0, cy + radius), (radius * c, cy - radius / 2), (-radius * c, cy - radius / 2)]


def mark_alpha(size, scale=1.0, ss=6):
    """The mark's coverage over a size x size square, filling `scale` of it."""
    small = size <= 20
    radius, width, round_ = 1.04, (0.2 if small else 0.11), (0.12 if small else 0.08)
    levels, dot = ((1.0,), 0.46) if small else ((1.0, 0.6), 0.27)
    n = size * ss
    c = ((np.arange(n) + 0.5) / n * 2 - 1) / scale
    x, y = np.meshgrid(c, c)
    px = 2 / n / scale
    cy = -radius / 4
    ring = lambda d: np.clip(0.5 - (np.abs(d) - width / 2) / px, 0, 1)
    fill = lambda d: np.clip(0.5 - d / px, 0, 1)
    layers = [ring(sd_polygon(x, y, triangle(radius * l - 2 * round_, cy)) - round_) for l in levels]
    layers.append(fill(sd_polygon(x, y, triangle(radius * dot - round_ * 0.6, cy)) - round_ * 0.6))
    return np.maximum.reduce(layers).reshape(size, ss, size, ss).mean(axis=(1, 3))


def rounded_square(size, inset, radius):
    ss = 6
    n = size * ss
    c = (np.arange(n) + 0.5) / ss
    x, y = np.meshgrid(c, c)
    half = size / 2 - inset
    qx = np.abs(x - size / 2) - (half - radius)
    qy = np.abs(y - size / 2) - (half - radius)
    d = np.hypot(np.maximum(qx, 0), np.maximum(qy, 0)) + np.minimum(np.maximum(qx, qy), 0) - radius
    return d.reshape(size, ss, size, ss).mean(axis=(1, 3))


def tile(size):
    inset = size * 0.035
    radius = size * 0.2
    d = rounded_square(size, inset, radius)
    edge = max(1.0, size / 90)
    inside = np.clip(0.5 - d, 0, 1)
    border = np.clip(0.5 - np.abs(d + edge / 2) + edge / 2 - 0.5, 0, 1) * inside
    rows = np.linspace(0, 1, size)[:, None]
    base = 22 + 4 * (1 - rows)  # #1a1a1a at the top to #161616
    rim = 50 + 12 * (1 - rows)
    rgb = base * (1 - border) + rim * border
    mark = mark_alpha(size, scale=0.66 if size > 20 else 0.74)
    rgb = rgb * (1 - mark) + 250 * mark
    out = np.zeros((size, size, 4), np.uint8)
    out[..., 0] = out[..., 1] = out[..., 2] = np.clip(rgb, 0, 255).round()
    out[..., 3] = (inside * 255).round()
    return Image.fromarray(out, "RGBA")


def ios_mark_alpha(size, scale, ss=3):
    """The iPhone icon's mark: three nested outlines of one stroke weight with
    equal gaps between their edges, and its outer outline's box centred a
    little low, so the downward triangle's heavy top doesn't make it sit high."""
    levels, width, round_, drop = (1.0, 0.66, 0.32), 0.105, 0.055, 0.09
    n = size * ss
    c = ((np.arange(n) + 0.5) / n * 2 - 1) / scale
    x, y = np.meshgrid(c, c)
    px = 2 / n / scale
    cy = -1 / 4 + drop
    ring = lambda d: np.clip(0.5 - (np.abs(d) - width / 2) / px, 0, 1)
    layers = [ring(sd_polygon(x, y, triangle(l - 2 * round_, cy)) - round_) for l in levels]
    return np.maximum.reduce(layers).reshape(size, ss, size, ss).mean(axis=(1, 3))


IOS = ROOT / "assistant" / "ios" / "Approver" / "Assets.xcassets" / "AppIcon.appiconset"
IOS_SCALE = 0.62  # the mark's share of the full-bleed square iOS masks


def ios_icons(size=1024):
    """The iPhone app's icon (assistant/ios): the same mark, full bleed, in
    the three appearances iOS draws. Any: white on Hex's iPhone dark (the
    app's Theme, #17191D at the top to #0A0B0D). Dark: the mark alone on
    clear, for iOS to put on its own dark. Tinted: a white mark on black, a
    grayscale iOS colors by lightness."""
    mark = ios_mark_alpha(size, scale=IOS_SCALE)
    rows = np.linspace(0, 1, size)[:, None, None]
    top, bottom = np.array([0x17, 0x19, 0x1D]), np.array([0x0A, 0x0B, 0x0D])
    bg = top * (1 - rows) + bottom * rows
    m = mark[..., None]
    any_ = bg * (1 - m) + 246 * m
    dark = np.zeros((size, size, 4))
    dark[..., :3] = 242
    dark[..., 3] = mark * 255
    tinted = np.repeat(mark[..., None], 3, axis=2) * 255
    as_img = lambda a, mode: Image.fromarray(np.clip(a, 0, 255).round().astype(np.uint8), mode)
    return {
        "AppIcon.png": as_img(np.broadcast_to(any_, (size, size, 3)), "RGB"),
        "AppIcon-Dark.png": as_img(dark, "RGBA"),
        "AppIcon-Tinted.png": as_img(tinted, "RGB"),
    }


MARK = ROOT / "assistant" / "ios" / "Approver" / "Assets.xcassets" / "Mark.imageset"


def ios_mark(size=360):
    """The mark alone, white on clear, for the app's screens: a template
    image SwiftUI tints (120 pt at 3x)."""
    mark = ios_mark_alpha(size, scale=0.96)
    out = np.zeros((size, size, 4))
    out[..., :3] = 255
    out[..., 3] = mark * 255
    return Image.fromarray(np.clip(out, 0, 255).round().astype(np.uint8), "RGBA")


def main():
    sizes = [16, 20, 24, 32, 40, 48, 64, 256]
    images = [tile(s) for s in sizes]
    path = ROOT / "resources" / "windows" / "assistant.ico"
    images[-1].save(path, sizes=[(s, s) for s in sizes], append_images=images[:-1])
    tile(256).save(ROOT / "resources" / "windows" / "assistant-256.png")
    print(f"wrote {path}")
    for name, image in ios_icons().items():
        image.save(IOS / name)
    print(f"wrote {IOS}")
    ios_mark().save(MARK / "Mark.png")
    print(f"wrote {MARK}")


if __name__ == "__main__":
    main()
