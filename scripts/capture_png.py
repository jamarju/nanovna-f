#!/usr/bin/env -S uv run
# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "pillow>=10.0.0",
# ]
# ///

"""Capture a NanoVNA-F screen via serial and save an 800x480 PNG.

Usage:
  uv run scripts/capture_png.py
  uv run scripts/capture_png.py --port /dev/cu.usbmodemXXXX
  uv run scripts/capture_png.py --out-dir captures --read-seconds 7.0
"""

from __future__ import annotations

import argparse
import datetime as dt
import fcntl
import glob
import os
import select
import termios
import time
from pathlib import Path

from PIL import Image

WIDTH = 800
HEIGHT = 480
FRAME_BYTES = WIDTH * HEIGHT * 2

HEAD_PATTERNS = (
    b"capture\r\n",
    b"\r\ncapture\r\n",
    b"capture\n",
    b"\ncapture\n",
)
TAIL_PATTERNS = (
    b"\r\nch> ",
    b"\nch> ",
    b"ch> ",
)


def find_ports() -> list[str]:
    patterns = [
        "/dev/cu.usbmodem*",
        "/dev/cu.usbserial*",
        "/dev/cu.wchusbserial*",
        "/dev/cu.SLAB_USBtoUART*",
    ]
    ports: list[str] = []
    for pattern in patterns:
        ports.extend(glob.glob(pattern))
    return sorted(set(ports))


def open_serial(path: str) -> int:
    fd = os.open(path, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
    attrs = termios.tcgetattr(fd)
    attrs[0] = 0
    attrs[1] = 0
    attrs[2] = termios.CS8 | termios.CREAD | termios.CLOCAL
    attrs[3] = 0
    attrs[4] = termios.B115200
    attrs[5] = termios.B115200
    termios.tcsetattr(fd, termios.TCSANOW, attrs)
    fcntl.fcntl(fd, fcntl.F_SETFL, 0)
    return fd


def read_for(fd: int, seconds: float) -> bytes:
    end = time.time() + seconds
    out = bytearray()
    while time.time() < end:
        ready, _, _ = select.select([fd], [], [], 0.05)
        if not ready:
            continue
        chunk = os.read(fd, 65536)
        if not chunk:
            break
        out.extend(chunk)
    return bytes(out)


def trim_console_wrapper(raw: bytes) -> bytes:
    data = raw

    for head in HEAD_PATTERNS:
        if data.startswith(head):
            data = data[len(head) :]
            break

    for tail in TAIL_PATTERNS:
        if data.endswith(tail):
            data = data[: -len(tail)]
            break

    return data


def rgb565_to_png(frame: bytes, png_path: Path) -> None:
    rgb = bytearray(WIDTH * HEIGHT * 3)
    rp = 0
    for i in range(0, len(frame), 2):
        v = frame[i] | (frame[i + 1] << 8)
        r = ((v >> 11) & 0x1F) * 255 // 31
        g = ((v >> 5) & 0x3F) * 255 // 63
        b = (v & 0x1F) * 255 // 31
        rgb[rp] = r
        rgb[rp + 1] = g
        rgb[rp + 2] = b
        rp += 3

    img = Image.frombytes("RGB", (WIDTH, HEIGHT), bytes(rgb))
    img.save(png_path)


def capture(fd: int, read_seconds: float) -> bytes:
    os.write(fd, b"\r")
    _ = read_for(fd, 0.2)
    os.write(fd, b"capture\r")
    return read_for(fd, read_seconds)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Capture NanoVNA-F screen to PNG")
    parser.add_argument("--port", help="Serial device path, e.g. /dev/cu.usbmodemXXXX")
    parser.add_argument("--out-dir", default="captures", help="Output directory")
    parser.add_argument("--read-seconds", type=float, default=7.0, help="Capture read duration")
    parser.add_argument("--list-ports", action="store_true", help="List candidate ports and exit")
    return parser.parse_args()


def main() -> int:
    args = parse_args()

    ports = find_ports()
    if args.list_ports:
        if not ports:
            print("No candidate serial ports found")
            return 1
        for p in ports:
            print(p)
        return 0

    port = args.port or (ports[0] if ports else None)
    if not port:
        print("No serial port found. Try --port or --list-ports.")
        return 1

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    stamp = dt.datetime.now().strftime("%Y%m%d-%H%M%S")

    try:
        fd = open_serial(port)
    except OSError as exc:
        print(f"Failed to open {port}: {exc}")
        return 1

    try:
        raw = capture(fd, args.read_seconds)
    finally:
        os.close(fd)

    trimmed = trim_console_wrapper(raw)

    raw_path = out_dir / f"capture-{stamp}.raw.bin"
    trim_path = out_dir / f"capture-{stamp}.trim.bin"
    frame_path = out_dir / f"capture-{stamp}.frame.bin"
    png_path = out_dir / f"capture-{stamp}.png"

    raw_path.write_bytes(raw)
    trim_path.write_bytes(trimmed)

    if len(trimmed) < FRAME_BYTES:
        print(f"Capture payload too short: {len(trimmed)} bytes (expected >= {FRAME_BYTES})")
        print(f"Saved raw payloads for inspection:\n- {raw_path}\n- {trim_path}")
        return 2

    frame = trimmed[:FRAME_BYTES]
    frame_path.write_bytes(frame)
    rgb565_to_png(frame, png_path)

    print(f"Port: {port}")
    print(f"raw_len={len(raw)} trim_len={len(trimmed)} frame_len={len(frame)}")
    print(f"Saved:\n- {png_path}\n- {raw_path}\n- {trim_path}\n- {frame_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
