# NanoVNA-F Web App Handoff (Codex)

This file is the project-context handoff for successor agents.

## 1. Mission
Build a browser app for Deepelec NanoVNA-F (HW 2.3/3.1, FW 1.0.5) over Web Serial that can:
- connect/control sweep
- render charts (Smith, SWR, others)
- perform calibration save/recall
- capture device screenshots as PNG

## 2. Current Architecture (Post Rehaul)
- App is served from `docs/` (GitHub Pages root).
- Transport: `docs/app/transport/web-serial-transport.js`
- Protocol + parser: `docs/app/protocol/nanovna-protocol.js`
- Session state machine: `docs/app/device/session.js`
- Domain transforms: `docs/app/domain/measurement.js`
- UI shell: `docs/app/ui/app-shell.js`
- Chart rendering: `docs/app/ui/charts.js`
- Persistence: `docs/app/storage/profile-store.js`

## 3. Acquisition Model (Important)
The app no longer uses asynchronous `data 0` polling.

Acquisition is now prompt-synchronized and driven by `scan`:
- `scan {start} {stop} {points} 2`
- Completion signal is `ch>` prompt
- No trace updates happen without an explicit scan operation
- `scan` does not update the on-device trace display (only app charts update)

Session acquisition modes:
- `idle`
- `continuous`

State lives in `state.acquisition`:
- `mode`
- `scansCompleted`
- `consecutiveErrors`
- `lastScanAt`

## 4. Connect Flow
On connect:
1. open serial
2. wake + ensure prompt
3. probe capabilities (`help`)
4. issue `pause` (if supported)
5. hydrate metadata (`sweep`, `edelay`, `cal`, `vbat`)
6. run one initial `scan` to populate charts

## 5. Metadata Sync Policy
- Idle-only metadata sync timer runs every 2500 ms in `session.js`.
- It syncs metadata (`sweep`, `edelay`, `cal`, `vbat`) only.
- It never reads trace data.
- Metadata sync is suspended whenever acquisition mode is `continuous`.

## 6. Command Arbitration
Any non-acquisition command (calibration, sweep apply, edelay, diagnostics raw command, screenshot capture) forces acquisition to idle first.

If continuous scan is active, it is stopped and not auto-resumed.

## 7. Strict Scan Parsing
`scanTrace` in `docs/app/protocol/nanovna-protocol.js` is strict:
- Parses numeric complex pairs only
- Surfaces firmware error lines (e.g. `sweep points exceeds range 301`, `usage: ...`)
- Requires exact point count match (`expected === received`)
- Point mismatch is a hard error

## 8. UI Behavior
Session controls:
- `Start Continuous` / `Stop Continuous`
- `Single Sweep`
- `Capture PNG`

During continuous mode:
- `Single Sweep` is disabled
- `Capture PNG` is disabled
- Diagnostics command run is disabled

## 9. Known Constraints
- Chromium-based browser required (Web Serial)
- Firmware target: Deepelec NanoVNA-F FW 1.0.5
- Sweep points max observed: 301
- `scan_bin` path is not implemented yet (text `scan` is phase 1 baseline)

## 10. Capture Notes
- Capture path remains protocol-driven in `captureScreenshot()`.
- UI no longer trims console wrappers; it converts an expected raw 800x480 RGB565 frame to PNG.
- Previous browser-side wrapper trimming code was removed as redundant.

## 11. Fast Repro Checklist
1. Serve app: `python3 -m http.server 8080`
2. Open `http://127.0.0.1:8080/docs/` and hard refresh (`Cmd+Shift+R`)
3. Connect NanoVNA serial port
4. Verify diagnostics:
   - `help`
   - `version`
   - `sweep`
5. Validate acquisition:
   - `Single Sweep` updates charts once
   - `Start Continuous` runs repeated `scan ... 2`
   - `Stop Continuous` halts after in-flight scan

## 12. NanoVNA-F Commands
scan scan_bin data frequencies freq sweep power offset bandwidth saveconfig clearconfig port gain test task touchcal touchtest pause resume cal save recall trace marker edelay capture vbat reset vbat_offset transform threshold help info version

## 13. Background Serve Notes (Codex)
When launching from Codex, sandboxed commands may fail to bind `8080` (`PermissionError: [Errno 1] Operation not permitted`) and detached jobs may be reaped when the command exits.

Preferred pattern:
1. Launch from an unrestricted session:
   - `python3 -m http.server 8080 >/tmp/nanovna-f-http.log 2>&1 &`
   - capture PID: `echo $!`
2. Verify server is up:
   - `curl -I http://127.0.0.1:8080/docs/`
3. Inspect logs if needed:
   - `tail -n 50 /tmp/nanovna-f-http.log`
4. Stop server:
   - `kill <pid>`
