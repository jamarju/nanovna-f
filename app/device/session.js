import { Emitter } from "../lib/emitter.js";
import { WebSerialTransport } from "../transport/web-serial-transport.js";
import { NanoVnaProtocol } from "../protocol/nanovna-protocol.js";

const DEFAULT_STATE = {
  connection: "disconnected",
  deviceInfo: null,
  capabilities: {},
  sweep: {
    startHz: 1_000_000,
    stopHz: 900_000_000,
    points: 101
  },
  calibration: {
    active: false,
    slot: null,
    completedSteps: [],
    statusText: "",
    terms: {
      Es: false,
      Er: false,
      Et: false,
      applied: false
    }
  },
  display: {
    edelayPs: 0
  },
  power: {
    voltageV: null,
    timestamp: 0,
    rawLine: ""
  },
  acquisitionPaused: false,
  traceFrame: {
    frequencies: [],
    samples: [],
    timestamp: 0
  },
  captureDiagnostics: null,
  backgroundPollingSuppressed: false,
  error: null
};

export class DeviceSession {
  constructor() {
    this.state = structuredClone(DEFAULT_STATE);
    this.emitter = new Emitter();
    this.transport = new WebSerialTransport();
    this.protocol = new NanoVnaProtocol(this.transport);
    this.queue = Promise.resolve();
    this.pollTimer = null;
    this.pollIntervalMs = 600;
    this.pollingEnabled = false;
    this.pollInFlight = false;

    this.transport.onError((error) => this.updateState({ error: error.message }));
    this.transport.onDisconnect(() => {
      this.stopPolling();
      this.updateState({ connection: "disconnected" });
    });
  }

  onState(handler) {
    handler(this.state);
    return this.emitter.on("state", handler);
  }

  onComm(handler) {
    return this.protocol.onComm(handler);
  }

  updateState(partial) {
    this.state = {
      ...this.state,
      ...partial,
      sweep: {
        ...this.state.sweep,
        ...(partial.sweep ?? {})
      },
      calibration: {
        ...this.state.calibration,
        ...(partial.calibration ?? {})
      },
      display: {
        ...this.state.display,
        ...(partial.display ?? {})
      },
      power: {
        ...this.state.power,
        ...(partial.power ?? {})
      },
      traceFrame: {
        ...this.state.traceFrame,
        ...(partial.traceFrame ?? {})
      }
    };
    this.emitter.emit("state", this.state);
  }

  enqueue(action) {
    const run = this.queue.then(() => action());
    this.queue = run.catch(() => {});
    return run.catch((error) => {
      this.updateState({ error: error.message });
      throw error;
    });
  }

  async connect() {
    if (!WebSerialTransport.supported()) {
      throw new Error("Web Serial API is not supported in this browser");
    }

    this.updateState({ connection: "connecting", error: null });
    await this.transport.open();
    await this.protocol.wake();

    return this.enqueue(async () => {
      const info = await this.protocol.getDeviceInfo();
      const capabilities = await this.protocol.probeCapabilities();
      const sweep = capabilities.sweep
        ? await this.protocol.getSweepConfig()
        : this.state.sweep;
      const edelayPs = capabilities.edelay
        ? await this.protocol.getElectricalDelay()
        : this.state.display.edelayPs;
      let calibration = this.state.calibration;
      if (capabilities.cal) {
        try {
          const status = await this.protocol.getCalibrationStatus();
          calibration = {
            ...calibration,
            active: status.completedSteps.length > 0,
            completedSteps: status.completedSteps,
            statusText: status.statusText,
            terms: status.terms ?? calibration.terms
          };
        } catch {
        }
      }
      let power = this.state.power;
      if (capabilities.vbat) {
        try {
          const battery = await this.protocol.getBatteryVoltage();
          if (Number.isFinite(battery?.voltageV)) {
            power = {
              voltageV: battery.voltageV,
              rawLine: battery.rawLine ?? "",
              timestamp: Date.now()
            };
          }
        } catch {
        }
      }
      let traceFrame = this.state.traceFrame;
      if (capabilities.data) {
        try {
          const trace = await this.protocol.readTrace(sweep);
          traceFrame = {
            ...trace,
            timestamp: Date.now()
          };
        } catch {
        }
      }

      this.updateState({
        connection: "connected",
        deviceInfo: info,
        capabilities,
        sweep,
        calibration,
        display: { edelayPs },
        power,
        traceFrame,
        error: null
      });

      this.startPolling();
    });
  }

  async disconnect() {
    this.stopPolling();
    await this.transport.close();
    this.updateState({ connection: "disconnected", captureDiagnostics: null });
  }

  startPolling(intervalMs = this.pollIntervalMs) {
    if (this.state.backgroundPollingSuppressed) {
      this.stopPolling();
      return;
    }
    const normalizedInterval = Number.isFinite(intervalMs)
      ? Math.max(150, Math.round(intervalMs))
      : 600;
    this.stopPolling();
    this.pollIntervalMs = normalizedInterval;
    this.pollingEnabled = true;
    this.scheduleNextPoll(0);
  }

  scheduleNextPoll(delayMs = this.pollIntervalMs) {
    if (!this.pollingEnabled || this.state.backgroundPollingSuppressed) {
      return;
    }
    const waitMs = Math.max(0, Math.round(delayMs));
    this.pollTimer = setTimeout(async () => {
      this.pollTimer = null;
      if (!this.pollingEnabled || this.state.connection !== "connected") {
        return;
      }
      await this.pollTrace();
      const nextDelay = Math.max(120, this.pollIntervalMs);
      this.scheduleNextPoll(nextDelay);
    }, waitMs);
  }

  stopPolling() {
    this.pollingEnabled = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async pollTrace() {
    if (this.state.backgroundPollingSuppressed) {
      return;
    }
    const caps = this.state.capabilities ?? {};
    if (this.pollInFlight || (!caps.data && !caps.vbat && !caps.sweep && !caps.edelay && !caps.cal)) {
      return;
    }
    this.pollInFlight = true;
    try {
      await this.enqueue(async () => {
        const partial = {};
        const now = Date.now();
        let sweep = this.state.sweep;

        if (caps.sweep) {
          try {
            const currentSweep = await this.protocol.getSweepConfig();
            partial.sweep = currentSweep;
            sweep = currentSweep;
          } catch {
          }
        }

        if (caps.edelay) {
          try {
            const edelayPs = await this.protocol.getElectricalDelay();
            if (Number.isFinite(edelayPs)) {
              partial.display = { edelayPs: Math.round(edelayPs) };
            }
          } catch {
          }
        }

        if (caps.cal) {
          const status = await this.readCalibrationStatus();
          if (status) {
            partial.calibration = {
              active: status.completedSteps.length > 0,
              completedSteps: status.completedSteps,
              statusText: status.statusText,
              terms: status.terms ?? this.state.calibration.terms
            };
          }
        }

        if (caps.vbat) {
          try {
            const battery = await this.protocol.getBatteryVoltage();
            if (Number.isFinite(battery?.voltageV)) {
              partial.power = {
                voltageV: battery.voltageV,
                rawLine: battery.rawLine ?? "",
                timestamp: now
              };
            }
          } catch {
          }
        }

        if (caps.data && !this.state.acquisitionPaused) {
          try {
            const trace = await this.protocol.readTrace(sweep);
            partial.traceFrame = {
              ...trace,
              timestamp: now
            };
          } catch {
          }
        }

        if (Object.keys(partial).length > 0) {
          this.updateState(partial);
        }
      });
    } catch {
    } finally {
      this.pollInFlight = false;
    }
  }

  async setSweepConfig(sweep) {
    return this.enqueue(async () => {
      const applied = await this.protocol.setSweepConfig(sweep);
      this.updateState({ sweep: applied });
    });
  }

  async runCalibrationStep(step) {
    return this.enqueue(async () => {
      await this.protocol.runCalibrationStep(step);
      const status = await this.waitForCalibrationStep(step);
      const completed = new Set(status?.completedSteps ?? this.state.calibration.completedSteps);
      this.updateState({
        calibration: {
          active: completed.size > 0,
          completedSteps: [...completed],
          statusText: status?.statusText ?? this.state.calibration.statusText,
          terms: status?.terms ?? this.state.calibration.terms
        }
      });
    });
  }

  async saveCalibration(slot) {
    return this.enqueue(async () => {
      await this.protocol.saveCal(slot);
      const sweep = await this.protocol.getSweepConfigFromFrequencies() ?? await this.protocol.getSweepConfig();
      const status = await this.readCalibrationStatus();
      this.updateState({
        calibration: {
          slot,
          active: (status?.completedSteps?.length ?? this.state.calibration.completedSteps.length) > 0,
          completedSteps: status?.completedSteps ?? this.state.calibration.completedSteps,
          statusText: status?.statusText ?? this.state.calibration.statusText,
          terms: status?.terms ?? this.state.calibration.terms
        }
      });
      this.updateState({ sweep });
    });
  }

  async recallCalibration(slot) {
    return this.enqueue(async () => {
      await this.protocol.recallCal(slot);
      const sweep = await this.protocol.getSweepConfigFromFrequencies() ?? await this.protocol.getSweepConfig();
      const status = await this.readCalibrationStatus();
      this.updateState({
        calibration: {
          slot,
          active: (status?.completedSteps?.length ?? this.state.calibration.completedSteps.length) > 0,
          completedSteps: status?.completedSteps ?? this.state.calibration.completedSteps,
          statusText: status?.statusText ?? this.state.calibration.statusText,
          terms: status?.terms ?? this.state.calibration.terms
        }
      });
      this.updateState({ sweep });
    });
  }

  async clearCalibration() {
    return this.enqueue(async () => {
      await this.protocol.clearCal();
      const status = await this.readCalibrationStatus();
      this.updateState({
        calibration: {
          active: status?.completedSteps?.length > 0,
          slot: null,
          completedSteps: status?.completedSteps ?? [],
          statusText: status?.statusText ?? "",
          terms: status?.terms ?? {
            Es: false,
            Er: false,
            Et: false,
            applied: false
          }
        }
      });
    });
  }

  async setTraceFormat(traceIndex, format) {
    return this.enqueue(async () => {
      await this.protocol.setTraceFormat(traceIndex, format);
    });
  }

  async setMarker(markerIndex, pointIndex) {
    return this.enqueue(async () => {
      await this.protocol.setMarker(markerIndex, pointIndex);
    });
  }

  async setElectricalDelay(delayPs) {
    return this.enqueue(async () => {
      await this.protocol.setElectricalDelay(delayPs);
      this.updateState({ display: { edelayPs: delayPs } });
    });
  }

  async captureScreenshot() {
    return this.runWithPollingPaused(async () => this.enqueue(async () => {
      try {
        const capture = await this.protocol.captureScreenshot();
        this.updateState({ captureDiagnostics: capture.diagnostics });
        return capture.blob;
      } catch (error) {
        this.updateState({ captureDiagnostics: this.protocol.getLastCaptureDiagnostics() });
        throw error;
      }
    }));
  }

  async pauseAcquisition() {
    return this.enqueue(async () => {
      await this.protocol.pauseDevice();
      this.updateState({ acquisitionPaused: true });
    });
  }

  async resumeAcquisition() {
    return this.enqueue(async () => {
      await this.protocol.resumeDevice();
      this.updateState({ acquisitionPaused: false });
    });
  }

  async runRawCommand(command, timeoutMs) {
    return this.runWithPollingPaused(async () => this.enqueue(async () => this.protocol.exec(command, timeoutMs)));
  }

  async runWithPollingPaused(action) {
    const shouldResume = this.pollingEnabled;
    if (shouldResume) {
      this.stopPolling();
    }
    try {
      return await action();
    } finally {
      if (shouldResume && this.state.connection === "connected") {
        this.startPolling();
      }
    }
  }

  async readCalibrationStatus() {
    try {
      return await this.protocol.getCalibrationStatus();
    } catch {
      return null;
    }
  }

  async waitForCalibrationStep(step, timeoutMs = 12_000) {
    const status = await this.protocol.getCalibrationStatus({
      timeoutMs: Math.max(2_000, timeoutMs),
      allowEmptyOnTimeout: false
    });
    return status;
  }

  setBackgroundPollingSuppressed(suppressed) {
    const next = Boolean(suppressed);
    if (next === this.state.backgroundPollingSuppressed) {
      return;
    }
    this.updateState({ backgroundPollingSuppressed: next });
    if (next) {
      this.stopPolling();
      return;
    }
    if (this.state.connection === "connected") {
      this.startPolling();
    }
  }
}
