import { DeviceSession } from "../device/session.js";
import { CALIBRATION_STEPS, isCalibrationComplete } from "../domain/calibration.js";
import {
  buildDelaySeries,
  buildTraceSeries,
  toLogMag,
  toReflectionCoefficient,
  toSwr
} from "../domain/measurement.js";
import { formatHz } from "../lib/format.js";
import { loadProfile, saveProfile } from "../storage/profile-store.js";
import { renderChart, traceIndexFromCanvasX } from "./charts.js";

const SWEEP_POINT_OPTIONS = [51, 101, 201, 301];

const CHART_TYPES = [
  { id: "swr", label: "SWR" },
  { id: "smith", label: "Smith" },
  { id: "logmag", label: "LogMag" },
  { id: "phase", label: "Phase" },
  { id: "delay", label: "Delay" },
  { id: "polar", label: "Polar" },
  { id: "linear", label: "Linear" },
  { id: "real", label: "Real" },
  { id: "imag", label: "Imag" },
  { id: "resistance", label: "Resistance" },
  { id: "reactance", label: "Reactance" },
  { id: "q", label: "Q factor" },
  { id: "izi", label: "IZI" }
];

function chartLabel(id) {
  return CHART_TYPES.find((t) => t.id === id)?.label ?? id;
}

function normalizeProfile(profile) {
  const slots = Array.isArray(profile.chartSlots) ? profile.chartSlots.filter(Boolean) : [];
  if (slots.length === 0) {
    slots.push("smith", "swr");
  }
  return {
    ...profile,
    chartSlots: slots
  };
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

async function chooseSaveHandle(filename) {
  if (typeof window.showSaveFilePicker !== "function") {
    return null;
  }
  return window.showSaveFilePicker({
    suggestedName: filename,
    types: [
      {
        description: "PNG image",
        accept: {
          "image/png": [".png"]
        }
      }
    ]
  });
}

async function saveWithHandle(handle, blob) {
  const writable = await handle.createWritable();
  await writable.write(blob);
  await writable.close();
}

function formatCaptureDiagnostics(diag) {
  if (!diag) {
    return "Capture: no data yet";
  }
  const lines = [
    `Capture: ${diag.success ? "OK" : "FAILED"} | frame target ${diag.frameTargetBytes} bytes`
  ];
  for (const attempt of diag.attempts ?? []) {
    const error = attempt.error ? ` err="${attempt.error}"` : "";
    const stop = attempt.stopReason ? ` stop=${attempt.stopReason}` : "";
    lines.push(
      `#${attempt.attempt} raw=${attempt.rawBytes} trim=${attempt.trimmedBytes} frame=${attempt.frameBytes} off=${attempt.frameOffset} chunks=${attempt.chunks} t=${attempt.elapsedMs}ms head=${attempt.envelopeHeadBytes} tail=${attempt.envelopeTailBytes}${stop}`
      + error
    );
  }
  return lines.join("\n");
}

function trimAsciiTail(raw) {
  const out = raw;
  const head = [
    new TextEncoder().encode("capture\r\n"),
    new TextEncoder().encode("\r\ncapture\r\n")
  ];
  let start = 0;
  for (const h of head) {
    if (out.length >= h.length) {
      let ok = true;
      for (let i = 0; i < h.length; i += 1) {
        if (out[i] !== h[i]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        start = h.length;
        break;
      }
    }
  }

  let end = out.length;
  const tails = [
    [0x0d, 0x0a, 0x63, 0x68, 0x3e, 0x20],
    [0x0a, 0x63, 0x68, 0x3e, 0x20],
    [0x63, 0x68, 0x3e, 0x20]
  ];
  for (const t of tails) {
    if (end < t.length) {
      continue;
    }
    let match = true;
    for (let i = 0; i < t.length; i += 1) {
      if (out[end - t.length + i] !== t[i]) {
        match = false;
        break;
      }
    }
    if (match) {
      end -= t.length;
      break;
    }
  }

  return out.slice(start, end);
}

function extractRgb565Payload(raw) {
  const width = 800;
  const height = 480;
  const size = width * height * 2;
  if (raw.length < size) {
    return null;
  }

  // Capture payload is expected to be exactly one full RGB565 frame.
  // If extra bytes exist, keep the first frame-length window after wrapper trim.
  return { width, height, data: raw.slice(0, size) };
}

function rgb565ToPng(raw, width, height) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Failed to allocate canvas context for PNG conversion");
  }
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
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => {
      if (b) {
        resolve(b);
        return;
      }
      reject(new Error("PNG encode failed"));
    }, "image/png");
  });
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
    if (!ctx) {
      throw new Error("Failed to allocate canvas context for BMP conversion");
    }
    ctx.drawImage(bitmap, 0, 0);
    return new Promise((resolve, reject) => {
      canvas.toBlob((b) => {
        if (b) {
          resolve(b);
          return;
        }
        reject(new Error("PNG encode failed"));
      }, "image/png");
    });
  }

  const raw = trimAsciiTail(new Uint8Array(await blob.arrayBuffer()));
  const rgb = extractRgb565Payload(raw);
  if (!rgb) {
    throw new Error(`Capture payload incomplete or unknown format (${raw.length} bytes)`);
  }
  return rgb565ToPng(rgb.data, rgb.width, rgb.height);
}

function featureAvailable(state, name) {
  return Boolean(state.capabilities?.[name]);
}

function getMinIndex(values) {
  let idx = 0;
  let min = Number.POSITIVE_INFINITY;
  for (let i = 0; i < values.length; i += 1) {
    if (values[i] < min) {
      min = values[i];
      idx = i;
    }
  }
  return idx;
}

function nearestIndexIndex(list, value, tolerance = 2) {
  for (let i = 0; i < list.length; i += 1) {
    if (Math.abs(list[i] - value) <= tolerance) {
      return i;
    }
  }
  return -1;
}

export class NanoVnaApp extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this.session = new DeviceSession();
    this.profile = normalizeProfile(loadProfile());
    this.state = null;
    this.userMarkers = [];
    this.lastSweepKey = "";
    this.unsubscribers = [];
    this.commCarry = { tx: "", rx: "" };
  }

  connectedCallback() {
    this.render();
    this.bindEvents();

    this.unsubscribers.push(this.session.onState((state) => {
      this.state = state;
      this.refresh();
    }));

    this.unsubscribers.push(this.session.onComm((event) => {
      this.appendCommEvent(event);
    }));
  }

  disconnectedCallback() {
    this.unsubscribers.forEach((unsubscribe) => unsubscribe());
    this.unsubscribers = [];
  }

  render() {
    this.shadowRoot.innerHTML = `
      <link rel="stylesheet" href="./styles.css" />
      <div class="app app-wide">
        <header class="header">
          <div>
            <h1>NanoVNA-F Web Console</h1>
            <p class="muted" id="subtitle">Status: <strong id="status-connection">disconnected</strong> | Model: <strong id="status-model">-</strong> | FW: <strong id="status-fw">-</strong> | HW: <strong id="status-hw">-</strong></p>
            <p id="status-error" class="error"></p>
          </div>
          <div class="header-actions">
            <button id="acq-toggle" class="secondary">Pause VNA</button>
            <button id="connect-btn">Connect</button>
            <button id="disconnect-btn" class="secondary">Disconnect</button>
          </div>
        </header>

        <section class="workspace">
          <aside class="left-panel">
            <article class="card">
              <h2>Sweep</h2>
              <label>Start (Hz)<input id="sweep-start" type="number" min="1" step="1000"></label>
              <label>Stop (Hz)<input id="sweep-stop" type="number" min="1" step="1000"></label>
              <label>Points
                <select id="sweep-points">
                  <option value="51">51</option>
                  <option value="101">101</option>
                  <option value="201">201</option>
                  <option value="301">301</option>
                </select>
              </label>
              <button id="apply-sweep">Apply Sweep</button>
              <p class="muted" id="sweep-summary"></p>
            </article>

            <article class="card">
              <h2>Display</h2>
              <label>Elec Delay (ps)<input id="edelay-ps" type="number" step="1" value="0"></label>
              <div class="row">
                <button id="apply-edelay" class="secondary">Set Delay</button>
                <button id="shot-btn">Capture PNG</button>
              </div>
              <label class="checkbox-line"><input id="auto-markers" type="checkbox" checked /> Auto markers (min SWR + min dB)</label>
              <div class="row">
                <button id="clear-markers" class="secondary">Clear User Markers</button>
                <button id="reset-charts" class="secondary">Reset Charts</button>
              </div>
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
                  <option value="5">5</option>
                </select>
              </label>
              <div class="row">
                <button id="cal-save">Save</button>
                <button id="cal-clear" class="danger">Clear</button>
              </div>
              <div class="recall-buttons" id="recall-buttons"></div>
              <p class="muted" id="cal-status"></p>
            </article>

            <article class="card diagnostics">
              <h2>Diagnostics</h2>
              <div class="row diag-row">
                <input id="diag-command" type="text" value="help" />
                <button id="diag-run">Run</button>
                <button id="diag-clear" class="secondary">Clear</button>
              </div>
              <p class="muted" id="diag-capabilities"></p>
              <pre id="diag-capture" class="diag-output"></pre>
              <pre id="diag-output" class="diag-output"></pre>
            </article>
          </aside>

          <section class="right-panel">
            <section id="chart-grid" class="chart-grid"></section>

            <article class="card diagnostics">
              <div class="comms-head">
                <h2>Comms</h2>
                <button id="comm-clear" class="secondary">Clear</button>
              </div>
              <p class="muted">Live PC ↔ VNA serial stream</p>
              <div id="comm-output" class="diag-output comm-output"></div>
            </article>
          </section>
        </section>
      </div>
    `;

    const calHost = this.$("#cal-buttons");
    for (const step of CALIBRATION_STEPS) {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.step = step;
      button.className = "secondary";
      button.textContent = step.toUpperCase();
      calHost.append(button);
    }

    const recallHost = this.$("#recall-buttons");
    for (let slot = 0; slot <= 5; slot += 1) {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.slot = String(slot);
      button.className = "secondary";
      button.textContent = `R${slot}`;
      recallHost.append(button);
    }

    this.$("#cal-slot").value = String(this.profile.slot ?? 0);
    this.$("#sweep-start").value = this.profile.sweep.startHz;
    this.$("#sweep-stop").value = this.profile.sweep.stopHz;
    this.$("#sweep-points").value = String(this.profile.sweep.points);
    this.$("#edelay-ps").value = this.profile.edelayPs ?? 0;
    this.$("#auto-markers").checked = this.profile.autoMarkers ?? true;

    this.renderChartGrid();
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

    this.$("#acq-toggle").addEventListener("click", async () => {
      try {
        if (this.state?.acquisitionPaused) {
          await this.session.resumeAcquisition();
        } else {
          await this.session.pauseAcquisition();
        }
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
      if (!Number.isFinite(sweep.startHz) || !Number.isFinite(sweep.stopHz) || !SWEEP_POINT_OPTIONS.includes(sweep.points)) {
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

    this.$("#apply-edelay").addEventListener("click", async () => {
      const value = Number(this.$("#edelay-ps").value);
      if (!Number.isFinite(value)) {
        this.notifyError(new Error("Invalid electrical delay"));
        return;
      }
      this.profile.edelayPs = Math.round(value);
      saveProfile(this.profile);
      try {
        await this.session.setElectricalDelay(Math.round(value));
      } catch (error) {
        this.notifyError(error);
      }
    });

    this.$("#shot-btn").addEventListener("click", async () => {
      const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
      const filename = `nanovna-capture-${timestamp}.png`;
      try {
        const captured = await this.session.captureScreenshot();
        const blob = await blobToPng(captured);
        let saveHandle = null;
        try {
          saveHandle = await chooseSaveHandle(filename);
        } catch (error) {
          if (error?.name === "AbortError") {
            return;
          }
          throw error;
        }
        if (saveHandle) {
          await saveWithHandle(saveHandle, blob);
        } else {
          downloadBlob(blob, filename);
        }
        this.appendDiag(`[capture] saved ${filename} (${blob.size} bytes)\n`);
      } catch (error) {
        this.notifyError(error);
      }
    });

    this.$("#auto-markers").addEventListener("change", (event) => {
      this.profile.autoMarkers = event.target.checked;
      saveProfile(this.profile);
      this.refreshCharts();
    });

    this.$("#clear-markers").addEventListener("click", () => {
      this.userMarkers = [];
      this.refreshCharts();
    });

    this.$("#reset-charts").addEventListener("click", () => {
      this.profile.chartSlots = ["smith", "swr"];
      saveProfile(this.profile);
      this.renderChartGrid();
      this.refreshCharts();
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

    this.$("#recall-buttons").addEventListener("click", async (event) => {
      const button = event.target.closest("button[data-slot]");
      if (!button) {
        return;
      }
      const slot = Number(button.dataset.slot);
      this.profile.slot = slot;
      saveProfile(this.profile);
      this.$("#cal-slot").value = String(slot);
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
      const command = this.$("#diag-command").value.trim();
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

    this.$("#comm-clear").addEventListener("click", () => {
      this.$("#comm-output").textContent = "";
    });
  }

  renderChartGrid() {
    const host = this.$("#chart-grid");
    host.innerHTML = "";
    const slots = this.profile.chartSlots.filter(Boolean);
    const renderItems = [...slots, null];

    for (let i = 0; i < renderItems.length; i += 1) {
      const type = renderItems[i];
      const card = document.createElement("article");
      card.className = "card chart-card";
      card.dataset.slot = String(i);

      if (!type) {
        card.innerHTML = `
          <div class="slot-placeholder">
            <div class="plus">+</div>
            <label>Add Chart
              <select class="slot-add-type">
                ${CHART_TYPES.map((t) => `<option value="${t.id}">${t.label}</option>`).join("")}
              </select>
            </label>
            <button class="slot-add">Add</button>
          </div>
        `;
        card.querySelector(".slot-add").addEventListener("click", () => {
          const sel = card.querySelector(".slot-add-type");
          this.profile.chartSlots.push(sel.value);
          saveProfile(this.profile);
          this.renderChartGrid();
          this.refreshCharts();
        });
      } else {
        card.innerHTML = `
          <div class="slot-head">
            <label>Type
              <select class="slot-type">
                ${CHART_TYPES.map((t) => `<option value="${t.id}" ${t.id === type ? "selected" : ""}>${t.label}</option>`).join("")}
              </select>
            </label>
            <button class="slot-remove danger">x</button>
          </div>
          <div class="chart-tooltip hidden"></div>
          <canvas class="slot-canvas" width="1200" height="840"></canvas>
        `;

        const select = card.querySelector(".slot-type");
        select.addEventListener("change", () => {
          this.profile.chartSlots[i] = select.value;
          saveProfile(this.profile);
          this.refreshCharts();
        });

        card.querySelector(".slot-remove").addEventListener("click", () => {
          this.profile.chartSlots.splice(i, 1);
          saveProfile(this.profile);
          this.renderChartGrid();
          this.refreshCharts();
        });

        const canvas = card.querySelector(".slot-canvas");
        canvas.addEventListener("click", (event) => {
          const rect = canvas.getBoundingClientRect();
          const x = ((event.clientX - rect.left) / rect.width) * canvas.width;
          const count = this.state?.traceFrame?.frequencies?.length ?? 0;
          const index = traceIndexFromCanvasX(canvas, count, x);
          const auto = this.getAutoMarkerIndices();
          if (auto.includes(index)) {
            return;
          }
          const existing = nearestIndexIndex(this.userMarkers, index);
          if (existing >= 0) {
            this.userMarkers.splice(existing, 1);
          } else {
            this.userMarkers.push(index);
            if (this.userMarkers.length > 8) {
              this.userMarkers.shift();
            }
          }
          this.refreshCharts();
        });

        canvas.addEventListener("mousemove", (event) => this.showSlotTooltip(i, event));
        canvas.addEventListener("mouseleave", () => this.hideSlotTooltip(i));
      }

      host.append(card);
    }
  }

  showSlotTooltip(slot, event) {
    const type = this.profile.chartSlots[slot] ?? null;
    if (!type || !this.state?.traceFrame?.samples?.length) {
      return;
    }
    const card = this.shadowRoot.querySelector(`.chart-card[data-slot="${slot}"]`);
    const canvas = card?.querySelector(".slot-canvas");
    const tip = card?.querySelector(".chart-tooltip");
    if (!canvas || !tip) {
      return;
    }

    const rect = canvas.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / rect.width) * canvas.width;
    const idx = traceIndexFromCanvasX(canvas, this.state.traceFrame.frequencies.length, x);

    const freq = this.state.traceFrame.frequencies[idx];
    const sample = this.state.traceFrame.samples[idx];
    let text = `${formatHz(freq)}`;

    if (type === "smith" || type === "polar") {
      const g = toReflectionCoefficient(sample);
      text += ` | Γ ${g.re.toFixed(3)} ${g.im >= 0 ? "+" : ""}${g.im.toFixed(3)}j`;
    } else if (type === "delay") {
      const ds = buildDelaySeries(this.state.traceFrame);
      const d = ds[Math.max(0, Math.min(ds.length - 1, idx - 1))];
      text += ` | DELAY ${d ? d.y.toFixed(2) : "-"} ns`;
    } else {
      const s = buildTraceSeries(this.state.traceFrame, type);
      const v = s[idx]?.y;
      text += ` | ${chartLabel(type).toUpperCase()} ${Number.isFinite(v) ? v.toFixed(2) : "-"}`;
    }

    tip.textContent = text;
    tip.classList.remove("hidden");
    tip.style.left = `${Math.max(8, Math.min(rect.width - 260, event.clientX - rect.left + 10))}px`;
    tip.style.top = `${Math.max(8, Math.min(rect.height - 26, event.clientY - rect.top + 10))}px`;
  }

  hideSlotTooltip(slot) {
    const tip = this.shadowRoot.querySelector(`.chart-card[data-slot="${slot}"] .chart-tooltip`);
    if (tip) {
      tip.classList.add("hidden");
    }
  }

  buildMarkers() {
    const markers = [];
    const samples = this.state?.traceFrame?.samples ?? [];
    const auto = [];

    if (this.profile.autoMarkers !== false && samples.length) {
      const swrValues = samples.map((sample) => toSwr(sample));
      const dbValues = samples.map((sample) => toLogMag(sample));
      auto.push({ index: getMinIndex(swrValues), label: "MIN SWR", color: "#ffd166" });
      auto.push({ index: getMinIndex(dbValues), label: "MIN dB", color: "#ff8fab" });
    }

    this.userMarkers.forEach((index, i) => {
      if (!auto.some((m) => m.index === index)) {
        markers.push({ index, label: `M${i + 1}`, color: "#9bf6ff" });
      }
    });

    markers.push(...auto);
    return markers;
  }

  getAutoMarkerIndices() {
    const samples = this.state?.traceFrame?.samples ?? [];
    if (this.profile.autoMarkers === false || !samples.length) {
      return [];
    }
    const swrValues = samples.map((sample) => toSwr(sample));
    const dbValues = samples.map((sample) => toLogMag(sample));
    return [getMinIndex(swrValues), getMinIndex(dbValues)];
  }

  refresh() {
    if (!this.state) {
      return;
    }

    this.$("#status-connection").textContent = this.state.connection;
    this.$("#status-model").textContent = this.state.deviceInfo?.model ?? "-";
    this.$("#status-fw").textContent = this.state.deviceInfo?.fwVersion ?? "-";
    this.$("#status-hw").textContent = this.state.deviceInfo?.hwVersion ?? "-";
    this.$("#status-error").textContent = this.state.error ?? "";
    this.$("#acq-toggle").textContent = this.state.acquisitionPaused ? "Resume VNA" : "Pause VNA";

    const sweepKey = `${this.state.sweep.startHz}:${this.state.sweep.stopHz}:${this.state.sweep.points}`;
    if (sweepKey !== this.lastSweepKey) {
      const active = this.shadowRoot.activeElement?.id;
      if (active !== "sweep-start") {
        this.$("#sweep-start").value = this.state.sweep.startHz;
      }
      if (active !== "sweep-stop") {
        this.$("#sweep-stop").value = this.state.sweep.stopHz;
      }
      if (active !== "sweep-points") {
        this.$("#sweep-points").value = String(this.state.sweep.points);
      }
      this.lastSweepKey = sweepKey;
    }

    if (this.shadowRoot.activeElement?.id !== "edelay-ps") {
      this.$("#edelay-ps").value = this.state.display?.edelayPs ?? 0;
    }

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

    for (const button of this.shadowRoot.querySelectorAll("#recall-buttons button")) {
      button.classList.toggle("active", Number(button.dataset.slot) === cal.slot);
    }

    const capabilities = Object.entries(this.state.capabilities ?? {})
      .filter(([, enabled]) => enabled)
      .map(([name]) => name)
      .join(", ");
    this.$("#diag-capabilities").textContent = capabilities
      ? `Capabilities: ${capabilities}`
      : "Capabilities: none detected yet";
    this.$("#diag-capture").textContent = formatCaptureDiagnostics(this.state.captureDiagnostics);

    this.applyCapabilityState();
    this.refreshCharts();
  }

  applyCapabilityState() {
    const connected = this.state.connection === "connected";
    const gated = {
      "#apply-sweep": featureAvailable(this.state, "sweep"),
      "#shot-btn": featureAvailable(this.state, "capture"),
      "#apply-edelay": featureAvailable(this.state, "edelay"),
      "#cal-save": featureAvailable(this.state, "save"),
      "#cal-clear": featureAvailable(this.state, "cal")
    };

    for (const [selector, allowed] of Object.entries(gated)) {
      this.$(selector).disabled = !connected || !allowed;
    }

    this.$("#sweep-start").disabled = !connected || !featureAvailable(this.state, "sweep");
    this.$("#sweep-stop").disabled = !connected || !featureAvailable(this.state, "sweep");
    this.$("#sweep-points").disabled = !connected || !featureAvailable(this.state, "sweep");
    this.$("#edelay-ps").disabled = !connected || !featureAvailable(this.state, "edelay");
    this.$("#cal-slot").disabled = !connected;

    for (const button of this.shadowRoot.querySelectorAll("#cal-buttons button")) {
      button.disabled = !connected || !featureAvailable(this.state, "cal");
    }
    for (const button of this.shadowRoot.querySelectorAll("#recall-buttons button")) {
      button.disabled = !connected || !featureAvailable(this.state, "recall");
    }
  }

  refreshCharts() {
    const markers = this.buildMarkers();
    for (let i = 0; i < this.profile.chartSlots.length; i += 1) {
      const type = this.profile.chartSlots[i];
      if (!type) {
        continue;
      }
      const canvas = this.shadowRoot.querySelector(`.chart-card[data-slot="${i}"] .slot-canvas`);
      if (!canvas) {
        continue;
      }
      renderChart(canvas, this.state?.traceFrame, type, markers);
    }
  }

  appendDiag(text) {
    const output = this.$("#diag-output");
    output.textContent += text;
    if (output.textContent.length > 25_000) {
      output.textContent = output.textContent.slice(-20_000);
    }
    output.scrollTop = output.scrollHeight;
  }

  appendCommLine(text, dir = "rx") {
    const output = this.$("#comm-output");
    const line = document.createElement("div");
    line.className = `comm-line ${dir === "tx" ? "tx" : "rx"}`;
    line.textContent = text;
    output.append(line);
    while (output.childNodes.length > 1000) {
      output.removeChild(output.firstChild);
    }
    output.scrollTop = output.scrollHeight;
  }

  appendCommEvent(event) {
    const stamp = new Date().toISOString().split("T")[1].replace("Z", "");
    const dir = event.dir === "tx" ? "tx" : "rx";

    if (event.mode === "binary") {
      const chunks = Number.isFinite(event.chunks) ? ` chunks=${event.chunks}` : "";
      const elapsed = Number.isFinite(event.elapsedMs) ? ` t=${event.elapsedMs}ms` : "";
      const timeout = event.timedOut ? " timeout" : "";
      const stop = event.stopReason ? ` stop=${event.stopReason}` : "";
      this.appendCommLine(`[${stamp}] ${dir.toUpperCase()} <binary ${event.size}B${chunks}${elapsed}${stop}${timeout}>`, dir);
      return;
    }

    const incoming = this.commCarry[dir] + String(event.text ?? "");
    const parts = incoming.split(/\r?\n/);
    this.commCarry[dir] = parts.pop() ?? "";

    for (const rawLine of parts) {
      const cleaned = rawLine.replace(/^(ch>|shell>|nanovna>)\s*/i, "");
      if (!cleaned) {
        continue;
      }
      this.appendCommLine(`[${stamp}] ${dir.toUpperCase()} ${cleaned}`, dir);
    }
  }

  notifyError(error) {
    this.session.updateState({ error: error.message ?? String(error) });
  }

  $(selector) {
    return this.shadowRoot.querySelector(selector);
  }
}

customElements.define("nanovna-app", NanoVnaApp);
