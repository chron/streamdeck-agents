#!/usr/bin/env python3
"""Generates the plugin's static PNG icons.

Stream Deck needs real PNGs on disk for the manifest icons (the live key faces
are SVG, sent at runtime). Written with zlib + struct so the project has no
image-library dependency.
"""
import struct
import zlib
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "com.paul.agents.sdPlugin" / "imgs"

BG = (28, 28, 30, 255)
AMBER = (255, 176, 32, 255)


def write_png(path, width, height, rows):
    raw = b"".join(b"\x00" + bytes(c for px in row for c in px) for row in rows)

    def chunk(tag, data):
        body = tag + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(raw, 9))
        + chunk(b"IEND", b"")
    )
    path.write_bytes(png)


def blend(under, over, alpha):
    return tuple(round(u + (o - u) * alpha) for u, o in zip(under[:3], over[:3])) + (255,)


def icon(size):
    """A dark tile with an amber dot — the 'agent waiting on you' signal."""
    cx = cy = (size - 1) / 2
    radius = size * 0.28
    rows = []
    for y in range(size):
        row = []
        for x in range(size):
            dist = ((x - cx) ** 2 + (y - cy) ** 2) ** 0.5
            # Distance-based coverage gives a cheap antialiased edge.
            coverage = max(0.0, min(1.0, radius - dist + 0.5))
            row.append(blend(BG, AMBER, coverage))
        rows.append(row)
    return rows


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    for name, size in [
        ("plugin-icon", 72),
        ("category-icon", 28),
        ("action-icon", 20),
        ("key-default", 72),
    ]:
        write_png(OUT / f"{name}.png", size, size, icon(size))
        write_png(OUT / f"{name}@2x.png", size * 2, size * 2, icon(size * 2))
        print(f"  {name}.png ({size}px) + @2x")


if __name__ == "__main__":
    main()
