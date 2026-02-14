# NanoVNA-F Web App Handoff (Codex)

This file is the project-context equivalent of a `CLAUDE.md` handoff.

## 1. Mission
Build a browser app for Deepelec NanoVNA-F (HW 2.3/3.1, FW 1.0.5) over Web Serial that can:
- connect/control sweep
- render charts (Smith, SWR, others)
- perform calibration save/recall
- capture device screenshots as PNG

Current state is functional but unstable in capture + some UX polish remains.

## 2. Current Repo State
- Branch: `main`
- There is one prior commit: `304419c` (initial working baseline)
- Working tree currently has many uncommitted changes.

Modified files:
- `app/device/session.js`
- `app/domain/measurement.js`
- `app/protocol/nanovna-protocol.js`
- `app/storage/profile-store.js`
- `app/ui/app-shell.js`
- `app/ui/charts.js`
- `styles.css`

Untracked:
- `.DS_Store` (ignore/remove)
- `captures/` (contains capture artifacts and reference PNGs)

## 3. Runtime / Serving
- Local server (example): `python3 -m http.server 8080`
- Open: `http://localhost:8080`
- Browser: Chromium-based only (Web Serial)

## 4. Hardware Facts Observed on Real Unit
Confirmed by direct serial probing:
- Prompt: `ch>`
- `version`: `1.0.5`
- `sweep` output format: `start stop points`
- `data 0` emits float pairs near unit magnitude (S11 complex)
- `capture` raw is RGB565 frame data with console wrapper.

Known-good direct capture from Python:
- `raw_len 768013`
- after trimming wrapper: `768000`
- decodes to `800x480 RGB`

Reference outputs (local):
- `captures/capture-20260213-204125.png` (good decode)
- sibling `.raw.bin`, `.trim.bin`, `.frame.bin`

## 5. Architecture Summary
- Transport: `app/transport/web-serial-transport.js`
- Protocol + command parser: `app/protocol/nanovna-protocol.js`
- Session queue/state machine: `app/device/session.js`
- Domain math: `app/domain/measurement.js`
- UI shell: `app/ui/app-shell.js`
- Chart rendering: `app/ui/charts.js`
- Persistence: `app/storage/profile-store.js`

## 6. Major UX/Feature Changes Already Done
- 2xN customizable chart grid (dynamic), default charts = Smith + SWR
- Add/remove chart slots with sequential placeholder
- Multiple chart types scaffolded (`swr`, `smith`, `logmag`, `phase`, `delay`, `polar`, `linear`, `real`, `imag`, `resistance`, `reactance`, `q`, `izi`)
- Click-to-toggle markers on charts
- Auto-markers (`MIN SWR`, `MIN dB`) with protection against manual overlap
- Electrical delay control
- 6 recall buttons (`R0..R5`)
- Comms panel with TX/RX color coding
- Header includes connection/model/fw/hw status

## 7. Critical Open Problems (Priority)

### P0: Capture still flaky in browser
Symptoms observed by user:
- `break received` errors
- occasional short capture payloads (`Capture payload incomplete...`)
- occasional Chrome serial error `5`

Recent changes attempted:
- strict frame-size checks
- binary min-bytes threshold
- retry logic variations
- pause/resume around capture (added then removed/re-added in different forms)

Current likely issue:
- serial timing/state around `capture` command is still unstable under Web Serial chunking + command queue interactions.

What to do next (recommended):
1. Isolate capture path in protocol (single-purpose path, minimal side effects).
2. Do NOT spam comm logging during binary capture (already reduced, verify still true).
3. Use deterministic capture state machine:
   - optional explicit `pause` command from UI/user (not hidden)
   - `capture`
   - read until either:
     - exact frame bytes + optional trailing prompt, OR
     - timeout
4. Parse wrappers in bytes only, never text-first for capture.
5. Add debug counters in protocol for capture attempts/bytes/chunks and show them in Diagnostics.
6. Keep Python reference script as the truth model.

### P1: Numeric parity with device display (LogMag etc.)
User reports value mismatch vs device screen in some states.
Possibly due to display scaling/trace mode/transform context differences.
Need systematic comparison at same frequency/index using live marker context.

### P1: Outlier spikes
User saw occasional spikes in logmag/smith.
Potential causes:
- occasional malformed parsed line,
- stale/partial frame update,
- race between polling and settings changes.

Mitigation already added:
- plausibility filtering on parsed complex samples in protocol.
Need verify this does not over-filter valid data.

## 8. UI Requests Not Yet Settled
- Comms pause UX was disliked; user explicitly requested real VNA pause command behavior.
- Current header has `Pause VNA` toggle (newer change).
- Ensure this control is reliable and does not lock UI.

## 9. Known User Preferences / Constraints
- Direct, pragmatic workflow.
- Wants things tested against real device behavior, not assumptions.
- For capture debugging: requested Python-first validation before JS changes.
- Wants chart text and numbers large and readable.
- Wants fewer gimmicky comm UX features.

## 10. Fast Repro Checklist
1. Start server: `python3 -m http.server 8080`
2. Hard refresh browser (`Cmd+Shift+R`)
3. Connect NanoVNA serial port
4. Verify commands in diagnostics:
   - `help`
   - `version`
   - `sweep`
   - `data 0`
5. Trigger capture and inspect:
   - comm lines around `TX capture`
   - error text if any
   - saved PNG dimensions/content

## 11. Suggested Immediate Next Actions for Successor Agent
1. Stabilize capture only; avoid touching unrelated UI until capture is solid.
2. Add a dedicated capture-debug panel entry (bytes received, chunks, trim lengths).
3. Keep one known-good pipeline mirrored from Python script.
4. Once capture is stable, resume value parity and outlier cleanup.

## 12. Useful Paths
- Main UI: `app/ui/app-shell.js`
- Capture/protocol logic: `app/protocol/nanovna-protocol.js`
- Math transforms: `app/domain/measurement.js`
- Charts: `app/ui/charts.js`
- Styles: `styles.css`
- Python/PNG references: `captures/`

