#!/usr/bin/env python3
"""Convert the generated icon into a marketplace PNG with transparent corners."""

from __future__ import annotations

import struct
import sys
import zlib
from pathlib import Path


def read_png(path: Path) -> tuple[int, int, list[bytearray]]:
    data = path.read_bytes()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise SystemExit(f"{path} is not a PNG")

    offset = 8
    width = height = 0
    bit_depth = color_type = 0
    idat = bytearray()

    while offset < len(data):
        length = struct.unpack(">I", data[offset : offset + 4])[0]
        chunk_type = data[offset + 4 : offset + 8]
        chunk = data[offset + 8 : offset + 8 + length]
        offset += 12 + length
        if chunk_type == b"IHDR":
            width, height, bit_depth, color_type, *_ = struct.unpack(">IIBBBBB", chunk)
        elif chunk_type == b"IDAT":
            idat.extend(chunk)
        elif chunk_type == b"IEND":
            break

    if bit_depth != 8 or color_type not in (2, 6):
        raise SystemExit(f"Unsupported PNG format: depth={bit_depth} color={color_type}")

    raw = zlib.decompress(bytes(idat))
    bpp = 3 if color_type == 2 else 4
    stride = width * bpp
    rows: list[bytearray] = []
    cursor = 0
    prev = bytearray(stride)

    def paeth(a: int, b: int, c: int) -> int:
        p = a + b - c
        pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
        if pa <= pb and pa <= pc:
            return a
        if pb <= pc:
            return b
        return c

    for _ in range(height):
        filter_type = raw[cursor]
        cursor += 1
        row = bytearray(raw[cursor : cursor + stride])
        cursor += stride
        if filter_type == 1:
            for i in range(stride):
                left = row[i - bpp] if i >= bpp else 0
                row[i] = (row[i] + left) & 255
        elif filter_type == 2:
            for i in range(stride):
                row[i] = (row[i] + prev[i]) & 255
        elif filter_type == 3:
            for i in range(stride):
                left = row[i - bpp] if i >= bpp else 0
                row[i] = (row[i] + ((left + prev[i]) // 2)) & 255
        elif filter_type == 4:
            for i in range(stride):
                left = row[i - bpp] if i >= bpp else 0
                up = prev[i]
                up_left = prev[i - bpp] if i >= bpp else 0
                row[i] = (row[i] + paeth(left, up, up_left)) & 255
        elif filter_type != 0:
            raise SystemExit(f"Unsupported PNG filter {filter_type}")
        rows.append(row)
        prev = row

    rgba_rows: list[bytearray] = []
    for row in rows:
        rgba = bytearray()
        if color_type == 2:
            for i in range(0, len(row), 3):
                rgba.extend((row[i], row[i + 1], row[i + 2], 255))
        else:
            rgba.extend(row)
        rgba_rows.append(rgba)
    return width, height, rgba_rows


def write_png(path: Path, width: int, height: int, rows: list[bytearray]) -> None:
    raw = bytearray()
    for row in rows:
        raw.append(0)
        raw.extend(row)

    def chunk(tag: bytes, payload: bytes) -> bytes:
        return struct.pack(">I", len(payload)) + tag + payload + struct.pack(">I", zlib.crc32(tag + payload) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    path.write_bytes(
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(bytes(raw), 9))
        + chunk(b"IEND", b"")
    )


def knock_out_corners(width: int, height: int, rows: list[bytearray]) -> None:
    def is_background(x: int, y: int) -> bool:
        i = x * 4
        r, g, b, a = rows[y][i : i + 4]
        return a > 0 and r > 235 and g > 235 and b > 235

    stack = [(0, 0), (width - 1, 0), (0, height - 1), (width - 1, height - 1)]
    seen = set()
    while stack:
        x, y = stack.pop()
        if (x, y) in seen or not (0 <= x < width and 0 <= y < height):
            continue
        seen.add((x, y))
        if not is_background(x, y):
            continue
        i = x * 4
        rows[y][i : i + 4] = b"\x00\x00\x00\x00"
        stack.extend(((x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)))


def main() -> None:
    src = Path(sys.argv[1])
    dest = Path(sys.argv[2])
    width, height, rows = read_png(src)
    knock_out_corners(width, height, rows)
    dest.parent.mkdir(parents=True, exist_ok=True)
    write_png(dest, width, height, rows)


if __name__ == "__main__":
    main()
