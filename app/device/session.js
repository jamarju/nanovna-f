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
  acquisition: {
    mode: "idle",
    scansCompleted: 0,
    consecutiveErrors: 0,
    lastScanAt: 0
  },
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

    this.metadataSyncTimer = null;
    this.metadataIntervalMs = 2500;
    this.metadataSyncInFlight = false;

    this.continuousEnabled = false;
    this.continuousLoopPromise = null;

    this.transport.onError((error) => this.updateState({ error: error.message }));
    this.transport.onDisconnect(() => {
      this.continuousEnabled = false;
      this.stopMetadataSync();
      this.updateState({
        connection: "disconnected",
        acquisition: {
          ...this.state.acquisition,
          mode: "idle"
        }
      });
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
      acquisition: {
        ...this.state.acquisition,
        ...(partial.acquisition ?? {})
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

    this.updateState({
      connection: "connecting",
      error: null,
      acquisition: {
        mode: "idle",
        scansCompleted: 0,
        consecutiveErrors: 0,
        lastScanAt: 0
      }
    });
    await this.transport.open();
    await this.protocol.wake();
    await this.protocol.ensurePrompt(1_500);

    await this.enqueue(async () => {
      const info = await this.protocol.getDeviceInfo();
      const capabilities = await this.protocol.probeCapabilities();

      if (capabilities.pause) {
        try {
          await this.protocol.pauseDevice();
        } catch {
        }
      }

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

      const traceFrame = this.state.traceFrame;
      const acquisition = {
        mode: "idle",
        scansCompleted: 0,
        consecutiveErrors: 0,
        lastScanAt: 0
      };

      this.updateState({
        connection: "connected",
        deviceInfo: info,
        capabilities,
        sweep,
        calibration,
        display: { edelayPs },
        power,
        traceFrame,
        acquisition,
        error: null
      });
    });

    this.startMetadataSync();
  }

  async disconnect() {
    this.continuousEnabled = false;
    await this.stopContinuousScan();
    this.stopMetadataSync();
    await this.transport.close();
    this.updateState({
      connection: "disconnected",
      captureDiagnostics: null,
      acquisition: {
        ...this.state.acquisition,
        mode: "idle"
      }
    });
  }

  startMetadataSync(intervalMs = this.metadataIntervalMs) {
    this.stopMetadataSync();
    if (this.state.backgroundPollingSuppressed) {
      return;
    }
    const normalizedInterval = Number.isFinite(intervalMs)
      ? Math.max(1000, Math.round(intervalMs))
      : 2500;
    this.metadataIntervalMs = normalizedInterval;
    this.scheduleMetadataSync(normalizedInterval);
  }

  stopMetadataSync() {
    if (this.metadataSyncTimer) {
      clearTimeout(this.metadataSyncTimer);
      this.metadataSyncTimer = null;
    }
  }

  scheduleMetadataSync(delayMs = this.metadataIntervalMs) {
    if (this.state.backgroundPollingSuppressed) {
      this.stopMetadataSync();
      return;
    }
    this.stopMetadataSync();
    const waitMs = Math.max(0, Math.round(delayMs));
    this.metadataSyncTimer = setTimeout(async () => {
      this.metadataSyncTimer = null;
      await this.syncMetadataOnce();
      if (this.state.connection === "connected") {
        this.scheduleMetadataSync(this.metadataIntervalMs);
      }
    }, waitMs);
  }

  async syncMetadataOnce() {
    if (this.metadataSyncInFlight) {
      return;
    }
    if (this.state.backgroundPollingSuppressed) {
      return;
    }
    if (this.state.connection !== "connected") {
      return;
    }
    if (this.state.acquisition.mode !== "idle") {
      return;
    }

    const caps = this.state.capabilities ?? {};
    if (!caps.sweep && !caps.edelay && !caps.cal && !caps.vbat) {
      return;
    }

    this.metadataSyncInFlight = true;
    try {
      await this.enqueue(async () => {
        if (this.state.connection !== "connected" || this.state.acquisition.mode !== "idle") {
          return;
        }

        const partial = {};
        const now = Date.now();

        if (caps.sweep) {
          try {
            partial.sweep = await this.protocol.getSweepConfig();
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

        if (Object.keys(partial).length > 0) {
          this.updateState(partial);
        }
      });
    } catch {
    } finally {
      this.metadataSyncInFlight = false;
    }
  }

  async ensureAcquisitionIdle() {
    if (this.state.acquisition.mode === "continuous" || this.continuousEnabled || this.continuousLoopPromise) {
      await this.stopContinuousScan();
    }
  }

  async startContinuousScan() {
    if (this.state.connection !== "connected") {
      throw new Error("Device is not connected");
    }
    if (!this.state.capabilities?.scan) {
      throw new Error("Firmware does not support scan command");
    }
    if (this.continuousEnabled && this.state.acquisition.mode === "continuous") {
      return;
    }

    await this.ensureAcquisitionIdle();

    this.continuousEnabled = true;
    this.updateState({
      acquisition: {
        ...this.state.acquisition,
        mode: "continuous",
        consecutiveErrors: 0
      }
    });

    this.runContinuousLoop();
  }

  async stopContinuousScan() {
    this.continuousEnabled = false;
    if (this.state.acquisition.mode === "continuous") {
      this.updateState({
        acquisition: {
          ...this.state.acquisition,
          mode: "idle"
        }
      });
    }
    if (this.continuousLoopPromise) {
      await this.continuousLoopPromise.catch(() => {});
    }
  }

  runContinuousLoop() {
    if (this.continuousLoopPromise) {
      return this.continuousLoopPromise;
    }

    this.continuousLoopPromise = (async () => {
      while (this.continuousEnabled && this.state.connection === "connected" && this.state.acquisition.mode === "continuous") {
        try {
          await this.enqueue(async () => {
            const trace = await this.protocol.scanTrace(this.state.sweep);
            const now = Date.now();
            this.updateState({
              traceFrame: {
                ...trace,
                timestamp: now
              },
              acquisition: {
                ...this.state.acquisition,
                mode: "continuous",
                scansCompleted: (this.state.acquisition?.scansCompleted ?? 0) + 1,
                consecutiveErrors: 0,
                lastScanAt: now
              },
              error: null
            });
          });
        } catch (error) {
          this.continuousEnabled = false;
          this.updateState({
            acquisition: {
              ...this.state.acquisition,
              mode: "idle",
              consecutiveErrors: (this.state.acquisition?.consecutiveErrors ?? 0) + 1
            },
            error: error.message
          });
          break;
        }
        await Promise.resolve();
      }
    })().finally(() => {
      this.continuousLoopPromise = null;
      if (!this.continuousEnabled && this.state.acquisition.mode === "continuous") {
        this.updateState({
          acquisition: {
            ...this.state.acquisition,
            mode: "idle"
          }
        });
      }
    });

    return this.continuousLoopPromise;
  }

  async singleScan() {
    if (!this.state.capabilities?.scan) {
      throw new Error("Firmware does not support scan command");
    }
    await this.ensureAcquisitionIdle();
    return this.enqueue(async () => {
      const trace = await this.protocol.scanTrace(this.state.sweep);
      const now = Date.now();
      this.updateState({
        traceFrame: {
          ...trace,
          timestamp: now
        },
        acquisition: {
          ...this.state.acquisition,
          mode: "idle",
          scansCompleted: (this.state.acquisition?.scansCompleted ?? 0) + 1,
          consecutiveErrors: 0,
          lastScanAt: now
        },
        error: null
      });
    });
  }

  async readDataBufferTrace() {
    if (this.state.connection !== "connected") {
      throw new Error("Device is not connected");
    }
    if (!this.state.capabilities?.data) {
      throw new Error("Firmware does not support data command");
    }
    if (this.state.acquisition.mode === "continuous") {
      throw new Error("Stop Sweep to run data 0 diagnostics");
    }
    return this.enqueue(async () => {
      const trace = await this.protocol.readDataTrace(this.state.sweep);
      const now = Date.now();
      this.updateState({
        traceFrame: {
          ...trace,
          timestamp: now
        },
        error: null
      });
      return trace;
    });
  }

  async setSweepConfig(sweep) {
    await this.ensureAcquisitionIdle();
    return this.enqueue(async () => {
      const applied = await this.protocol.setSweepConfig(sweep);
      this.updateState({ sweep: applied });
    });
  }

  async runCalibrationStep(step) {
    await this.ensureAcquisitionIdle();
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
    await this.ensureAcquisitionIdle();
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
    await this.ensureAcquisitionIdle();
    return this.enqueue(async () => {
      await this.protocol.recallCal(slot);
      const sweep = await this.protocol.getSweepConfigFromFrequencies() ?? await this.protocol.getSweepConfig();
      let edelayPs = this.state.display?.edelayPs ?? 0;
      if (this.state.capabilities?.edelay) {
        try {
          const fromDevice = await this.protocol.getElectricalDelay();
          if (Number.isFinite(fromDevice)) {
            edelayPs = Math.round(fromDevice);
          }
        } catch {
        }
      }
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
      this.updateState({
        sweep,
        display: {
          edelayPs: Math.round(Number(edelayPs) || 0)
        }
      });
    });
  }

  async clearCalibration() {
    await this.ensureAcquisitionIdle();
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
    await this.ensureAcquisitionIdle();
    return this.enqueue(async () => {
      await this.protocol.setElectricalDelay(delayPs);
      this.updateState({ display: { edelayPs: delayPs } });
    });
  }

  async captureScreenshot() {
    await this.ensureAcquisitionIdle();
    return this.enqueue(async () => {
      try {
        const capture = await this.protocol.captureScreenshot();
        this.updateState({ captureDiagnostics: capture.diagnostics });
        return capture.blob;
      } catch (error) {
        this.updateState({ captureDiagnostics: this.protocol.getLastCaptureDiagnostics() });
        throw error;
      }
    });
  }

  async runRawCommand(command, timeoutMs) {
    await this.ensureAcquisitionIdle();
    return this.enqueue(async () => this.protocol.exec(command, timeoutMs));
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
    if (next === Boolean(this.state.backgroundPollingSuppressed)) {
      return;
    }
    this.updateState({ backgroundPollingSuppressed: next });
    if (next) {
      this.stopMetadataSync();
      return;
    }
    if (this.state.connection === "connected") {
      this.startMetadataSync();
    }
  }
}
