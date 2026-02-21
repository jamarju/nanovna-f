# NanoVNA-F Web Console

Framework-free browser app for Deepelec NanoVNA-F (HW 2.3/3.1) focused on FW 1.0.5.

![NanoVNA-F Web Console dark screenshot](img/screenshot_dark.png)

Hosted page: https://jamarju.github.io/nanovna-f

## Features

- Web Serial connection (Chromium desktop)
- Prompt-synchronized acquisition using `scan {start} {stop} {points} 2`
- Single sweep and continuous sweep controls
- Smith + multi-format chart rendering
- Calibration workflow with OPEN/SHORT/LOAD/ISOLN/THRU/DONE
- Calibration slot save (`S0..S6`) and recall (`R0..R6`)
- Recall auto-runs a fresh single scan and applies recalled sweep/delay
- Electrical delay control (saved with calibration slot state)
- Screenshot capture/download (device `capture` -> PNG conversion)
- Local profile persistence + antenna record storage
- Capability-aware UI fallback when firmware commands differ

## Quick Start (Local)

1. Serve the repo root over HTTP:
   - `python3 -m http.server 8080`
2. Open:
   - `http://localhost:8080/docs/`
3. Connect NanoVNA-F via USB and grant serial access.

## GitHub Pages

This repo is prepared for GitHub Pages from the `docs/` folder on branch `main`.

- Repository: `jamarju/nanovna-f`
- Expected URL: `https://jamarju.github.io/nanovna-f`
- App root in Pages: `docs/`

## Acquisition Model

- On connect, the app wakes prompt, probes capabilities, sends `pause` (if supported), syncs metadata, then runs one initial `scan`.
- `Single Sweep` runs exactly one scan.
- `Start Continuous` runs one scan at a time and waits for `ch>` completion before the next.
- The app does not use async `data 0` polling for live acquisition.
- During continuous mode, incompatible actions are blocked (for example screenshot capture and diagnostics command run).

## Firmware Compatibility

- Optimized for Deepelec NanoVNA-F FW 1.0.5
- Uses `help` capability probing and disables unsupported controls automatically
- Requires firmware support for `scan` for normal acquisition

## Project Structure

- `docs/index.html`: app entry (GitHub Pages root)
- `docs/styles.css`: global + component styling
- `docs/app/transport/web-serial-transport.js`: Web Serial I/O
- `docs/app/protocol/nanovna-protocol.js`: command execution/parsing, strict scan parsing
- `docs/app/device/session.js`: command queue, acquisition state machine, idle metadata sync
- `docs/app/domain/measurement.js`: measurement transforms
- `docs/app/ui/app-shell.js`: UI and workflows
- `docs/app/ui/charts.js`: chart rendering
- `docs/app/storage/profile-store.js`: browser persistence
- `info/manual-test-matrix.md`: manual validation checklist

## Known Limits

- Chromium-only (Web Serial)
- Sweep points max observed: 301
- `scan_bin` acquisition path is not implemented yet
- Scan responses with point-count mismatch are treated as hard errors

## Firmware Probe Quickstart

After connecting, in Diagnostics run:

1. `help`
2. `version`
3. `sweep`
4. `scan 100000 150000 101 2`
5. `capture`
