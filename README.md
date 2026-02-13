# NanoVNA-F Web Console

Framework-free browser app for Deepelec NanoVNA-F (HW 2.3/3.1) focused on FW 1.0.5 compatibility.

## Features

- Web Serial connection (Chromium desktop)
- Live trace rendering
- Smith chart rendering
- Sweep control (start/stop/points)
- Marker control
- Calibration workflow and slot save/recall/clear
- Screenshot capture/download
- Local profile persistence (format/sweep/slot)
- Capability-aware UI fallback when firmware commands differ

## Run

1. Serve the directory over a local web server.
2. Open in Chrome or Edge.
3. Connect NanoVNA-F via USB.
4. Click `Connect` and grant serial access.

Example local servers:

- `python3 -m http.server 8080`
- `npx serve .`

Open `http://localhost:8080`.

## Firmware Compatibility Policy

- Optimized for Deepelec NanoVNA-F FW 1.0.5
- Uses capability probing (`help`) and disables unsupported controls automatically
- If `capture` output format differs, file is still downloadable as raw payload

## Project Structure

- `index.html`: app entry
- `styles.css`: global + component styling
- `app/transport/web-serial-transport.js`: Web Serial I/O
- `app/protocol/nanovna-protocol.js`: command execution and parsing
- `app/device/session.js`: state machine, command queue, polling
- `app/domain/measurement.js`: measurement transforms
- `app/domain/calibration.js`: calibration helpers
- `app/storage/profile-store.js`: browser persistence
- `app/ui/app-shell.js`: UI and workflows
- `app/ui/charts.js`: trace + Smith rendering

## Known Limits

- Chromium-only (Web Serial)
- Screenshot decoding may vary across firmware variants
- Data parser currently targets `data 0` complex pairs

## Manual Validation

See `docs/manual-test-matrix.md`.

## Firmware Probe Quickstart

After connecting, use the Diagnostics panel:

1. Run `help`
2. Run `version`
3. Run `sweep`
4. Run `data 0`
5. Run `capture`

Copy outputs if behavior differs from expected so protocol parsing can be tightened for your exact unit.
