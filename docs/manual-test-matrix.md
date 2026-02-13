# Manual Test Matrix

## Environment

- Browser: Chrome stable and Edge stable
- Device: NanoVNA-F HW 2.3 and HW 3.1
- Firmware: Deepelec 1.0.5

## Scenarios

1. Connection lifecycle
- Connect and approve serial port
- Disconnect and reconnect without page reload
- Expected: state updates correctly, no frozen controls

2. Sweep control
- Set start/stop/points and apply
- Expected: sweep summary updates, trace refresh continues

3. Trace format + marker
- Switch LogMag/Phase
- Set marker index and apply
- Expected: marker appears on trace and Smith views

4. Calibration workflow
- Run OPEN/SHORT/LOAD/THRU/DONE
- Save to slot, disconnect, reconnect, recall slot
- Expected: completion status and slot tracking update

5. Screenshot
- Trigger capture and download file
- Expected: file is downloaded (png/bin depending on payload)

6. Capability fallback
- Test on firmware with missing command(s)
- Expected: unsupported controls are disabled, app remains usable
