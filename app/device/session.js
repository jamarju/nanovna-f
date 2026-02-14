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
    completedSteps: []
  },
  display: {
    edelayPs: 0
  },
  acquisitionPaused: false,
  traceFrame: {
    frequencies: [],
    samples: [],
    timestamp: 0
  },
  captureDiagnostics: null,
  error: null
};

export class DeviceSession {
  constructor() {
    this.state = structuredClone(DEFAULT_STATE);
    this.emitter = new Emitter();
    this.transport = new WebSerialTransport();
    this.protocol = new NanoVnaProtocol(this.transport);
    this.queue = Promise.resolve();
    this.poller = null;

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

      this.updateState({
        connection: "connected",
        deviceInfo: info,
        capabilities,
        sweep,
        display: { edelayPs },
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

  startPolling(intervalMs = 600) {
    this.stopPolling();
    this.poller = setInterval(() => {
      if (this.state.connection !== "connected") {
        return;
      }
      this.pollTrace();
    }, intervalMs);
  }

  stopPolling() {
    if (this.poller) {
      clearInterval(this.poller);
      this.poller = null;
    }
  }

  async pollTrace() {
    if (!this.state.capabilities.data) {
      return;
    }
    try {
      await this.enqueue(async () => {
        const trace = await this.protocol.readTrace(this.state.sweep);
        this.updateState({
          traceFrame: {
            ...trace,
            timestamp: Date.now()
          }
        });
      });
    } catch {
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
      const completed = new Set(this.state.calibration.completedSteps);
      completed.add(step);
      this.updateState({
        calibration: {
          active: true,
          completedSteps: [...completed]
        }
      });
    });
  }

  async saveCalibration(slot) {
    return this.enqueue(async () => {
      await this.protocol.saveCal(slot);
      const sweep = await this.protocol.getSweepConfigFromFrequencies() ?? await this.protocol.getSweepConfig();
      this.updateState({ calibration: { slot, active: true } });
      this.updateState({ sweep });
    });
  }

  async recallCalibration(slot) {
    return this.enqueue(async () => {
      await this.protocol.recallCal(slot);
      const sweep = await this.protocol.getSweepConfigFromFrequencies() ?? await this.protocol.getSweepConfig();
      this.updateState({ calibration: { slot, active: true } });
      this.updateState({ sweep });
    });
  }

  async clearCalibration() {
    return this.enqueue(async () => {
      await this.protocol.clearCal();
      this.updateState({
        calibration: {
          active: false,
          slot: null,
          completedSteps: []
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
      this.stopPolling();
      this.updateState({ acquisitionPaused: true });
    });
  }

  async resumeAcquisition() {
    return this.enqueue(async () => {
      await this.protocol.resumeDevice();
      if (this.state.connection === "connected") {
        this.startPolling();
      }
      this.updateState({ acquisitionPaused: false });
    });
  }

  async runRawCommand(command, timeoutMs) {
    return this.runWithPollingPaused(async () => this.enqueue(async () => this.protocol.exec(command, timeoutMs)));
  }

  async runWithPollingPaused(action) {
    const shouldResume = Boolean(this.poller);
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
}
