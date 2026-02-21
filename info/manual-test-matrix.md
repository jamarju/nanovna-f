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

2. Prompt-synchronized single sweep
- Click `Single Sweep`
- Verify one `TX scan ... 2` command in comms and one prompt-complete response
- Expected: charts update exactly once per click

3. Continuous sweep loop
- Click `Start Continuous`, let it run for 20-30 seconds, then `Stop Continuous`
- Expected: repeated `scan` cycles, one in-flight command at a time, stop takes effect after current scan completes

4. No legacy `data 0` path
- While using single and continuous sweep, inspect comms log
- Expected: no `TX data 0` commands

5. Idle metadata sync
- Keep acquisition idle and change sweep/edelay/cal on the device itself
- Expected: UI metadata updates within ~2.5 seconds without trace changes

6. Calibration workflow
- Run OPEN/SHORT/LOAD/THRU/DONE
- Save to slot, disconnect, reconnect, recall slot
- Expected: completion status and slot tracking update

7. Screenshot capture gating
- Start continuous mode, verify `Capture PNG` is disabled
- Stop continuous mode, trigger capture and download file
- Expected: capture works only in idle mode

8. Diagnostics gating
- Start continuous mode
- Expected: diagnostics command input/run is disabled
- Stop continuous mode and run `help`
- Expected: command execution resumes

9. Capability fallback
- Test on firmware with missing command(s)
- Expected: unsupported controls are disabled, app remains usable
