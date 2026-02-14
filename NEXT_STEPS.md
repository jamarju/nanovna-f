# Next Steps (Execution Checklist)

1. Stabilize capture first (P0), do not change unrelated UI while debugging.
2. Reproduce capture failure with fresh hard refresh + real device.
3. Add temporary capture debug stats in UI: total bytes, chunk count, trim result bytes, elapsed time.
4. Keep comm logging minimal during binary capture (avoid per-chunk heavy rendering).
5. Implement a deterministic capture read loop aligned to Python reference behavior.
6. Verify capture output is always `800x480` PNG and visually correct.
7. Remove temporary debug noise once capture is stable.
8. Validate no `break received` and no Chrome serial error `5` during repeated captures.
9. Revisit logmag parity vs device display using same marker frequency/index.
10. Recheck outlier spikes and confirm parser filtering does not corrupt valid samples.

## Quick Repro Commands
- Serve app: `python3 -m http.server 8080`
- Open: `http://localhost:8080`
- Diagnostics sanity: `help`, `version`, `sweep`, `data 0`

## Files to Touch First
- `app/protocol/nanovna-protocol.js`
- `app/ui/app-shell.js`
- `app/device/session.js`

## Reference Artifacts
- `captures/capture-20260213-204125.png`
- `captures/capture-20260213-204125.raw.bin`
- `captures/capture-20260213-204125.trim.bin`
- `captures/capture-20260213-204125.frame.bin`
