import { DeviceSession } from "../device/session.js";
import { CALIBRATION_STEPS, isCalibrationComplete } from "../domain/calibration.js";
import { formatHz } from "../lib/format.js";
import { defaultProfile, loadProfile, saveProfile } from "../storage/profile-store.js";
import { renderSmith, renderTrace } from "./charts.js";

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

async function blobToPng(blob) {
  if (blob.type === "image/png") {
    return blob;
  }

  if (blob.type === "image/bmp") {
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bitmap, 0, 0);
    return new Promise((resolve) => canvas.toBlob((b) => resolve(b), "image/png"));
  }

  if (blob.type === "application/octet-stream") {
    const raw = new Uint8Array(await blob.arrayBuffer());
    const dim = detectRgb565Dimensions(raw.length);
    if (!dim) {
      return blob;
    }
    return rgb565ToPng(raw, dim.width, dim.height);
  }

  return blob;
}

function detectRgb565Dimensions(length) {
  const pairs = length / 2;
  if (!Number.isInteger(pairs)) {
    return null;
  }
  const known = [
    { width: 320, height: 240 },
    { width: 480, height: 320 },
    { width: 800, height: 480 }
  ];
  return known.find((k) => k.width * k.height === pairs) ?? null;
}

function rgb565ToPng(raw, width, height) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  const img = ctx.createImageData(width, height);

  for (let i = 0, px = 0; i + 1 < raw.length; i += 2, px += 4) {
    const value = (raw[i + 1] << 8) | raw[i];
    const r = (value >> 11) & 0x1f;
    const g = (value >> 5) & 0x3f;
    const b = value & 0x1f;
    img.data[px] = (r * 255) / 31;
    img.data[px + 1] = (g * 255) / 63;
    img.data[px + 2] = (b * 255) / 31;
    img.data[px + 3] = 255;
  }

  ctx.putImageData(img, 0, 0);
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b), "image/png"));
}

function featureAvailable(state, name) {
  return Boolean(state.capabilities?.[name]);
}

export class NanoVnaApp extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this.session = new DeviceSession();
    this.profile = loadProfile();
    this.state = null;
    this.markerIndex = 0;
    this.unsubscribers = [];
  }

  connectedCallback() {
    this.render();
    this.bindEvents();

    const unsubscribe = this.session.onState((state) => {
      this.state = state;
      this.refresh();
    });

    this.unsubscribers.push(unsubscribe);
  }

  disconnectedCallback() {
    this.unsubscribers.forEach((unsubscribe) => unsubscribe());
    this.unsubscribers = [];
  }

  render() {
    this.shadowRoot.innerHTML = `
      <link rel="stylesheet" href="./styles.css" />
      <div class="app">
        <header class="header">
          <div>
            <h1>NanoVNA-F Web Console</h1>
            <p class="muted" id="subtitle">Chromium + Web Serial</p>
          </div>
          <div class="header-actions">
            <button id="connect-btn">Connect</button>
            <button id="disconnect-btn" class="secondary">Disconnect</button>
          </div>
        </header>

        <section class="status-grid">
          <article class="card">
            <h2>Connection</h2>
            <div class="kv"><span>Status</span><strong id="status-connection">disconnected</strong></div>
            <div class="kv"><span>Model</span><strong id="status-model">-</strong></div>
            <div class="kv"><span>FW</span><strong id="status-fw">-</strong></div>
            <div class="kv"><span>HW</span><strong id="status-hw">-</strong></div>
            <p id="status-error" class="error"></p>
          </article>

          <article class="card">
            <h2>Sweep</h2>
            <label>Start (Hz)<input id="sweep-start" type="number" min="1" step="1000"></label>
            <label>Stop (Hz)<input id="sweep-stop" type="number" min="1" step="1000"></label>
            <label>Points<input id="sweep-points" type="number" min="11" max="1001" step="1"></label>
            <button id="apply-sweep">Apply Sweep</button>
            <p class="muted" id="sweep-summary"></p>
          </article>

          <article class="card">
            <h2>Trace and Marker</h2>
            <label>Format
              <select id="trace-format">
                <option value="logmag">LogMag</option>
                <option value="phase">Phase</option>
              </select>
            </label>
            <label>Marker Point<input id="marker-index" type="number" min="0" step="1" value="0"></label>
            <button id="apply-marker" class="secondary">Apply Marker</button>
            <button id="shot-btn">Capture Screenshot</button>
          </article>

          <article class="card">
            <h2>Calibration</h2>
            <div class="cal-buttons" id="cal-buttons"></div>
            <label>Slot
              <select id="cal-slot">
                <option value="0">0</option>
                <option value="1">1</option>
                <option value="2">2</option>
                <option value="3">3</option>
                <option value="4">4</option>
              </select>
            </label>
            <div class="row">
              <button id="cal-save">Save</button>
              <button id="cal-recall" class="secondary">Recall</button>
              <button id="cal-clear" class="danger">Clear</button>
            </div>
            <p class="muted" id="cal-status"></p>
          </article>
        </section>

        <section class="charts">
          <article class="card chart-card">
            <h2>Trace</h2>
            <canvas id="trace-canvas" width="920" height="320"></canvas>
          </article>
          <article class="card chart-card">
            <h2>Smith</h2>
            <canvas id="smith-canvas" width="920" height="320"></canvas>
          </article>
        </section>

        <section class="card diagnostics">
          <h2>Diagnostics</h2>
          <div class="row diag-row">
            <input id="diag-command" type="text" value="help" />
            <button id="diag-run">Run</button>
            <button id="diag-clear" class="secondary">Clear</button>
          </div>
          <p class="muted" id="diag-capabilities"></p>
          <pre id="diag-output" class="diag-output"></pre>
        </section>
      </div>
    `;

    const buttonsHost = this.$("#cal-buttons");
    for (const step of CALIBRATION_STEPS) {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.step = step;
      button.className = "secondary";
      button.textContent = step.toUpperCase();
      buttonsHost.append(button);
    }

    this.$("#trace-format").value = this.profile.traceFormat;
    this.$("#cal-slot").value = String(this.profile.slot ?? 0);
    this.$("#sweep-start").value = this.profile.sweep.startHz;
    this.$("#sweep-stop").value = this.profile.sweep.stopHz;
    this.$("#sweep-points").value = this.profile.sweep.points;
  }

  bindEvents() {
    this.$("#connect-btn").addEventListener("click", async () => {
      try {
        await this.session.connect();
      } catch (error) {
        this.notifyError(error);
      }
    });

    this.$("#disconnect-btn").addEventListener("click", async () => {
      try {
        await this.session.disconnect();
      } catch (error) {
        this.notifyError(error);
      }
    });

    this.$("#apply-sweep").addEventListener("click", async () => {
      const sweep = {
        startHz: Number(this.$("#sweep-start").value),
        stopHz: Number(this.$("#sweep-stop").value),
        points: Number(this.$("#sweep-points").value)
      };

      if (!Number.isFinite(sweep.startHz) || !Number.isFinite(sweep.stopHz) || !Number.isFinite(sweep.points)) {
        this.notifyError(new Error("Invalid sweep values"));
        return;
      }

      this.profile.sweep = sweep;
      saveProfile(this.profile);

      try {
        await this.session.setSweepConfig(sweep);
      } catch (error) {
        this.notifyError(error);
      }
    });

    this.$("#trace-format").addEventListener("change", async (event) => {
      const format = event.target.value;
      this.profile.traceFormat = format;
      saveProfile(this.profile);
      this.refreshCharts();

      if (this.state?.connection !== "connected") {
        return;
      }

      if (featureAvailable(this.state, "trace")) {
        try {
          await this.session.setTraceFormat(0, format);
        } catch {
        }
      }
    });

    this.$("#apply-marker").addEventListener("click", async () => {
      const value = Number(this.$("#marker-index").value);
      this.markerIndex = Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
      this.refreshCharts();

      if (this.state?.connection !== "connected") {
        return;
      }
      if (featureAvailable(this.state, "marker")) {
        try {
          await this.session.setMarker(0, this.markerIndex);
        } catch {
        }
      }
    });

    this.$("#shot-btn").addEventListener("click", async () => {
      try {
        const captured = await this.session.captureScreenshot();
        const blob = await blobToPng(captured);
        const ext = blob.type === "image/png" ? "png" : "bin";
        const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
        downloadBlob(blob, `nanovna-capture-${timestamp}.${ext}`);
      } catch (error) {
        this.notifyError(error);
      }
    });

    this.$("#cal-buttons").addEventListener("click", async (event) => {
      const button = event.target.closest("button[data-step]");
      if (!button) {
        return;
      }
      try {
        await this.session.runCalibrationStep(button.dataset.step);
      } catch (error) {
        this.notifyError(error);
      }
    });

    this.$("#cal-save").addEventListener("click", async () => {
      const slot = Number(this.$("#cal-slot").value);
      this.profile.slot = slot;
      saveProfile(this.profile);
      try {
        await this.session.saveCalibration(slot);
      } catch (error) {
        this.notifyError(error);
      }
    });

    this.$("#cal-recall").addEventListener("click", async () => {
      const slot = Number(this.$("#cal-slot").value);
      this.profile.slot = slot;
      saveProfile(this.profile);
      try {
        await this.session.recallCalibration(slot);
      } catch (error) {
        this.notifyError(error);
      }
    });

    this.$("#cal-clear").addEventListener("click", async () => {
      try {
        await this.session.clearCalibration();
      } catch (error) {
        this.notifyError(error);
      }
    });

    this.$("#diag-run").addEventListener("click", async () => {
      const input = this.$("#diag-command");
      const command = input.value.trim();
      if (!command) {
        return;
      }
      try {
        const lines = await this.session.runRawCommand(command, 10_000);
        this.appendDiag(`$ ${command}\n${lines.join("\n") || "(no output)"}\n`);
      } catch (error) {
        this.appendDiag(`$ ${command}\n[error] ${error.message}\n`);
        this.notifyError(error);
      }
    });

    this.$("#diag-clear").addEventListener("click", () => {
      this.$("#diag-output").textContent = "";
    });
  }

  refresh() {
    if (!this.state) {
      return;
    }
    if (!("serial" in navigator)) {
      this.$("#subtitle").textContent = "Web Serial unavailable in this browser";
    }

    this.$("#status-connection").textContent = this.state.connection;
    this.$("#status-model").textContent = this.state.deviceInfo?.model ?? "-";
    this.$("#status-fw").textContent = this.state.deviceInfo?.fwVersion ?? "-";
    this.$("#status-hw").textContent = this.state.deviceInfo?.hwVersion ?? "-";
    this.$("#status-error").textContent = this.state.error ?? "";

    this.$("#sweep-start").value = this.state.sweep.startHz;
    this.$("#sweep-stop").value = this.state.sweep.stopHz;
    this.$("#sweep-points").value = this.state.sweep.points;
    this.$("#sweep-summary").textContent = `${formatHz(this.state.sweep.startHz)} -> ${formatHz(this.state.sweep.stopHz)}, ${this.state.sweep.points} pts`;

    const cal = this.state.calibration;
    const complete = isCalibrationComplete(cal.completedSteps);
    this.$("#cal-status").textContent = complete
      ? `Complete, slot ${cal.slot ?? "-"}`
      : `Steps: ${cal.completedSteps.join(", ") || "none"}`;

    for (const button of this.shadowRoot.querySelectorAll("#cal-buttons button")) {
      const step = button.dataset.step;
      button.classList.toggle("active", cal.completedSteps.includes(step));
    }

    const capabilities = Object.entries(this.state.capabilities ?? {})
      .filter(([, enabled]) => enabled)
      .map(([name]) => name)
      .join(", ");
    this.$("#diag-capabilities").textContent = capabilities
      ? `Capabilities: ${capabilities}`
      : "Capabilities: none detected yet";

    this.applyCapabilityState();
    this.refreshCharts();
  }

  applyCapabilityState() {
    const connected = this.state.connection === "connected";
    const gated = {
      "#apply-sweep": featureAvailable(this.state, "sweep"),
      "#shot-btn": featureAvailable(this.state, "capture"),
      "#apply-marker": featureAvailable(this.state, "marker"),
      "#cal-save": featureAvailable(this.state, "save"),
      "#cal-recall": featureAvailable(this.state, "recall"),
      "#cal-clear": featureAvailable(this.state, "cal")
    };

    for (const [selector, allowed] of Object.entries(gated)) {
      this.$(selector).disabled = !connected || !allowed;
    }

    for (const button of this.shadowRoot.querySelectorAll("#cal-buttons button")) {
      button.disabled = !connected || !featureAvailable(this.state, "cal");
    }
  }

  refreshCharts() {
    const traceCanvas = this.$("#trace-canvas");
    const smithCanvas = this.$("#smith-canvas");
    renderTrace(traceCanvas, this.state?.traceFrame, this.profile.traceFormat, this.markerIndex);
    renderSmith(smithCanvas, this.state?.traceFrame, this.markerIndex);
  }

  notifyError(error) {
    this.session.updateState({ error: error.message ?? String(error) });
  }

  appendDiag(text) {
    const output = this.$("#diag-output");
    output.textContent += text;
    output.scrollTop = output.scrollHeight;
  }

  $(selector) {
    return this.shadowRoot.querySelector(selector);
  }
}

customElements.define("nanovna-app", NanoVnaApp);
