import { DeviceSession } from "../device/session.js";
import { CALIBRATION_STEPS } from "../domain/calibration.js";
import {
  coerceAntennaRecord,
  createAntennaRecordId,
  loadAntennaRecords,
  saveAntennaRecords
} from "../storage/antenna-record-store.js";
import {
  buildDelaySeries,
  buildTraceSeries,
  toImpedance,
  toReflectionCoefficient,
  toSwr
} from "../domain/measurement.js";
import { formatHz } from "../lib/format.js";
import { loadProfile, saveProfile } from "../storage/profile-store.js";
import { renderChart, traceIndexFromCanvasX } from "./charts.js";

const SWEEP_POINT_OPTIONS = [51, 101, 201, 301];
const THEME_MODES = new Set(["system", "dark", "light"]);
const CALIBRATION_STEP_HINTS = {
  open: "Leave TX open (nothing connected).",
  short: "Connect SHORT standard to TX.",
  load: "Connect 50 Ω LOAD to TX.",
  isoln: "Connect 50 Ω LOAD to TX for isolation.",
  thru: "Connect TX and RX with a thru cable.",
  done: "Apply the collected calibration steps."
};
const CALIBRATION_CAPTURE_STEPS = ["open", "short", "load", "isoln", "thru"];
const CALIBRATION_HELP_TEXT = [
  "Calibration quick guide:",
  "- Reset calibration data before starting a new calibration workflow.",
  "- Set sweep start/stop/points first, then calibrate.",
  "- Typical workflow: calibrate at delay = 0 ps with standards connected directly.",
  "- After calibration, set electrical delay to compensate cable/reference-plane shift.",
  "",
  "1-port (antenna/S11 on PORT 1):",
  "- Connect standards to PORT 1 (TX/S11).",
  "- Run OPEN, SHORT, LOAD, then press DONE once.",
  "- O/S/L must all be captured before DONE for a proper 1-port solve.",
  "- On Smith: OPEN should be near right, SHORT near left, LOAD near center.",
  "",
  "2-port extras (mainly for S21/transmission work):",
  "- THRU: connect PORT 1 <-> PORT 2 directly.",
  "- ISOLN: isolation/leakage capture (typically done with a load setup).",
  "- THRU and ISOLN are independent captures.",
  "- For S21/filter/cable-through work, THRU is recommended; ISOLN is optional but useful for high attenuation/leakage cases.",
  "- For antenna-only S11 on PORT 1, ISOLN/THRU are usually both optional.",
  "- If you use THRU/ISOLN, capture them before DONE.",
  "",
  "Important notes:",
  "- Delay is saved with each calibration slot and restored on recall.",
  "- Changing delay changes phase reference and can move apparent O/S/L points.",
  "- If sweep range or point count changes, recalibrate for best accuracy."
].join("\n");
const EDELAY_HELP_TEXT = "Saved with calibration slots. Set after calibration to compensate extra transmission-line length (reference-plane shift).";
const SCAN_ENGINE_NOTE = "Device trace display is paused; this app acquires fresh data with explicit scan commands.";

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
  const themeMode = THEME_MODES.has(profile.themeMode) ? profile.themeMode : "system";
  return {
    ...profile,
    themeMode,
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
  const width = 800;
  const height = 480;
  const expectedBytes = width * height * 2;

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

  const raw = new Uint8Array(await blob.arrayBuffer());
  if (raw.length !== expectedBytes) {
    throw new Error(`Capture payload size mismatch (${raw.length}/${expectedBytes} bytes)`);
  }
  return rgb565ToPng(raw, width, height);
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

function nearestIndexIndex(list, value, tolerance = 0) {
  for (let i = 0; i < list.length; i += 1) {
    if (Math.abs(list[i] - value) <= tolerance) {
      return i;
    }
  }
  return -1;
}

function formatRecordTime(iso) {
  try {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) {
      return "";
    }
    return date.toLocaleString([], {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit"
    });
  } catch {
    return "";
  }
}

function recordsFromImportPayload(payload) {
  if (Array.isArray(payload)) {
    return payload;
  }
  if (payload && typeof payload === "object") {
    if (Array.isArray(payload.records)) {
      return payload.records;
    }
    return [payload];
  }
  return [];
}

function formatScaledUnit(value, units, precision = 2) {
  const abs = Math.abs(value);
  for (const unit of units) {
    if (abs < unit.max) {
      return `${(value * unit.scale).toFixed(precision)} ${unit.name}`;
    }
  }
  const fallback = units[units.length - 1];
  return `${(value * fallback.scale).toFixed(precision)} ${fallback.name}`;
}

function formatOhms(value, precision = 2) {
  if (!Number.isFinite(value)) {
    return "inf Ω";
  }
  return formatScaledUnit(value, [
    { max: 1, scale: 1e3, name: "mΩ" },
    { max: 1e3, scale: 1, name: "Ω" },
    { max: 1e6, scale: 1e-3, name: "kΩ" },
    { max: 1e9, scale: 1e-6, name: "MΩ" },
    { max: Number.POSITIVE_INFINITY, scale: 1e-9, name: "GΩ" }
  ], precision);
}

function formatValueForChart(type, value) {
  if (!Number.isFinite(value)) {
    return "-";
  }
  if (type === "linear" || type === "real" || type === "imag") {
    return value.toFixed(4);
  }
  if (type === "resistance" || type === "reactance") {
    return formatOhms(value);
  }
  if (type === "izi") {
    return formatOhms(value, 3);
  }
  if (type === "phase") {
    return `${value.toFixed(1)} deg`;
  }
  if (type === "q") {
    return value.toFixed(3);
  }
  if (type === "delay") {
    return `${value.toFixed(2)} ns`;
  }
  return value.toFixed(2);
}

function formatReactiveAtFrequency(reactanceOhm, frequencyHz) {
  const parts = formatReactanceDetails(reactanceOhm, frequencyHz);
  if (!parts.auxValueText) {
    return `X ${parts.xValueText}`;
  }
  return `X ${parts.xValueText} | ${parts.auxKind} ${parts.auxValueText}`;
}

function formatReactanceDetails(reactanceOhm, frequencyHz) {
  if (!Number.isFinite(reactanceOhm)) {
    return {
      xValueText: "inf Ω",
      auxKind: "",
      auxValueText: ""
    };
  }
  const xValueText = formatOhms(reactanceOhm);
  if (!Number.isFinite(frequencyHz) || frequencyHz <= 0 || Math.abs(reactanceOhm) < 1e-9) {
    return {
      xValueText,
      auxKind: "",
      auxValueText: ""
    };
  }
  if (reactanceOhm < 0) {
    const cFarads = 1 / (2 * Math.PI * frequencyHz * Math.abs(reactanceOhm));
    const cText = formatScaledUnit(cFarads, [
      { max: 1e-12, scale: 1e15, name: "fF" },
      { max: 1e-9, scale: 1e12, name: "pF" },
      { max: 1e-6, scale: 1e9, name: "nF" },
      { max: 1e-3, scale: 1e6, name: "uF" },
      { max: 1, scale: 1e3, name: "mF" },
      { max: Number.POSITIVE_INFINITY, scale: 1, name: "F" }
    ]);
    return {
      xValueText,
      auxKind: "C",
      auxValueText: cText
    };
  }
  const lHenries = reactanceOhm / (2 * Math.PI * frequencyHz);
  const lText = formatScaledUnit(lHenries, [
    { max: 1e-9, scale: 1e12, name: "pH" },
    { max: 1e-6, scale: 1e9, name: "nH" },
    { max: 1e-3, scale: 1e6, name: "uH" },
    { max: 1, scale: 1e3, name: "mH" },
    { max: Number.POSITIVE_INFINITY, scale: 1, name: "H" }
  ]);
  return {
    xValueText,
    auxKind: "L",
    auxValueText: lText
  };
}

function formatSmithReadout(sample, frequencyHz) {
  const z = toImpedance(sample);
  if (!Number.isFinite(z.r) || !Number.isFinite(z.x)) {
    return {
      rValueText: "inf Ω",
      xValueText: "inf Ω",
      auxKind: "",
      auxValueText: ""
    };
  }
  const reactance = formatReactanceDetails(z.x, frequencyHz);
  return {
    rValueText: formatOhms(z.r),
    xValueText: reactance.xValueText,
    auxKind: reactance.auxKind,
    auxValueText: reactance.auxValueText
  };
}

function formatSmithImpedance(sample, frequencyHz) {
  const parts = formatSmithReadout(sample, frequencyHz);
  return parts.auxValueText
    ? `R ${parts.rValueText} | X ${parts.xValueText} | ${parts.auxKind} ${parts.auxValueText}`
    : `R ${parts.rValueText} | X ${parts.xValueText}`;
}

function formatCalibrationSummary(calibration) {
  const steps = new Set(calibration?.completedSteps ?? []);
  const terms = calibration?.terms ?? {};
  const hasEs = Boolean(terms.Es);
  const hasEr = Boolean(terms.Er);
  const hasEt = Boolean(terms.Et);
  const applied = Boolean(terms.applied);
  const captured = CALIBRATION_CAPTURE_STEPS.filter((step) => steps.has(step));
  const missingReflection = ["open", "short", "load"].filter((step) => !steps.has(step));

  const parts = [];
  if (!captured.length && !hasEs && !hasEr && !hasEt && !applied) {
    parts.push("No calibration captured.");
    parts.push("Run OPEN -> SHORT -> LOAD -> DONE.");
    return parts.join(" ");
  }

  if (hasEs && hasEr && hasEt) {
    parts.push(applied ? "2-port calibration active." : "2-port terms solved, not applied.");
  } else if (hasEs && hasEr) {
    parts.push(applied ? "1-port calibration active." : "1-port terms solved, not applied.");
    if (!hasEt) {
      parts.push("Add THRU then DONE for transmission.");
    }
  } else if (hasEr || hasEs || hasEt) {
    const termList = [hasEs ? "Es" : "", hasEr ? "Er" : "", hasEt ? "Et" : ""].filter(Boolean).join("+");
    parts.push(`Partial terms present (${termList}).`);
  } else if (captured.length) {
    parts.push(`Captured: ${captured.map((step) => step.toUpperCase()).join(", ")}.`);
  }

  if (missingReflection.length) {
    parts.push(`Missing: ${missingReflection.map((step) => step.toUpperCase()).join(", ")}.`);
  }
  if (steps.has("isoln")) {
    parts.push("Isolation captured.");
  }
  if (!steps.has("done")) {
    parts.push("Press DONE to solve/apply.");
  } else if (!applied) {
    parts.push("Press DONE to apply.");
  }
  return parts.join(" ");
}

export class NanoVnaApp extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this.session = new DeviceSession();
    this.profile = normalizeProfile(loadProfile());
    this.antennaRecords = loadAntennaRecords();
    this.activeRecordId = null;
    this.state = null;
    this.userMarkers = [];
    this.uiShadow = {
      sweepStartHz: null,
      sweepStopHz: null,
      sweepPoints: null,
      edelayPs: null
    };
    this.lastConnection = null;
    this.unsubscribers = [];
    this.commCarry = { tx: "", rx: "" };
    this.hoverIndex = null;
    this.captureBusy = false;
    this.singleScanBusy = false;
    this.recallBusySlot = null;
    this.calibrationBusyStep = null;
    this.debugMode = false;
    this.data0Rows = [];
    this.data0LastAt = 0;
    this.themeMediaQuery = typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)")
      : null;
    this.resolvedTheme = this.resolveTheme(this.profile.themeMode);
    this.themeMediaHandler = () => {
      if (this.profile.themeMode !== "system") {
        return;
      }
      this.applyTheme();
      this.refreshCharts();
    };
    this.calHelpOutsideHandler = null;
    this.calHelpKeyHandler = null;
  }

  connectedCallback() {
    this.render();
    this.bindEvents();
    this.bindThemeMedia();
    this.applyTheme();
    this.applyDebugMode();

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
    this.unbindThemeMedia();
    if (this.calHelpOutsideHandler) {
      document.removeEventListener("pointerdown", this.calHelpOutsideHandler, true);
      this.calHelpOutsideHandler = null;
    }
    if (this.calHelpKeyHandler) {
      window.removeEventListener("keydown", this.calHelpKeyHandler, true);
      this.calHelpKeyHandler = null;
    }
  }

  render() {
    this.shadowRoot.innerHTML = `
      <link rel="stylesheet" href="./styles.css" />
      <div class="app app-wide">
        <header class="header">
          <div>
            <h1>NanoVNA-F Web Console</h1>
            <p class="muted" id="subtitle">Status: <strong id="status-connection">disconnected</strong> | Model: <strong id="status-model">-</strong> | FW: <strong id="status-fw">-</strong> | VBAT: <strong id="status-vbat">-</strong> | Acq: <strong id="status-acq">idle</strong> | Debug: <strong id="status-debug">off</strong></p>
            <p id="status-error" class="error"></p>
          </div>
          <div class="header-actions">
            <div class="theme-switch" role="group" aria-label="Theme">
              <button type="button" class="theme-btn" data-theme-mode="system" title="Use system theme">◑ Auto</button>
              <button type="button" class="theme-btn" data-theme-mode="dark" title="Use dark theme">☾ Dark</button>
              <button type="button" class="theme-btn" data-theme-mode="light" title="Use light theme">☼ Light</button>
            </div>
            <label class="debug-switch">
              <input id="debug-mode-toggle" type="checkbox" />
              Debug
            </label>
          </div>
        </header>

        <section class="workspace">
          <aside class="left-panel">
            <article class="card">
              <h2>Session</h2>
              <div class="row row-actions session-row">
                <button id="connect-toggle">Connect</button>
                <button id="shot-btn" class="secondary">Capture PNG</button>
              </div>
              <p class="muted">${SCAN_ENGINE_NOTE}</p>
            </article>

            <article class="card" id="edelay-card">
              <h2>Electrical Delay</h2>
              <div class="row form-row display-delay-row">
                <label>Delay (ps)<input id="edelay-ps" type="number" step="1" value="0"></label>
                <button id="apply-edelay" class="secondary">Set Delay</button>
              </div>
              <p class="muted">${EDELAY_HELP_TEXT}</p>
            </article>

            <article class="card" id="calibration-card">
              <h2 class="card-title-row">
                <span>Calibration</span>
                <span class="inline-help-wrap">
                  <button
                    id="cal-help"
                    class="inline-help-icon"
                    type="button"
                    aria-label="Calibration procedure help"
                    aria-describedby="cal-help-tooltip"
                    aria-expanded="false"
                  >?</button>
                  <span id="cal-help-tooltip" class="inline-help-tooltip" role="tooltip"></span>
                </span>
              </h2>
              <div class="row form-row">
                <label>Start (Hz)<input id="sweep-start" type="number" min="1" step="1000"></label>
                <label>End (Hz)<input id="sweep-stop" type="number" min="1" step="1000"></label>
              </div>
              <div class="row form-row sweep-apply-row">
                <label>Points
                  <select id="sweep-points">
                    <option value="51">51</option>
                    <option value="101">101</option>
                    <option value="201">201</option>
                    <option value="301">301</option>
                  </select>
                </label>
                <button id="apply-sweep">Set Sweep</button>
              </div>
              <p class="muted" id="sweep-summary"></p>
              <button id="cal-clear" class="danger">Reset Cal</button>
              <div class="cal-buttons" id="cal-buttons"></div>
              <p class="muted">Save slot</p>
              <div class="save-slot-buttons" id="save-slot-buttons"></div>
              <p class="muted" id="cal-status"></p>
            </article>

            <article class="card" id="recall-scan-card">
              <h2>Recall + Scan</h2>
              <p class="muted">Recall applies slot sweep/delay and runs a single scan.</p>
              <div class="recall-buttons" id="recall-buttons"></div>
              <div class="row row-actions scan-row">
                <button id="single-scan-btn" class="secondary">Single Sweep</button>
                <button id="acq-toggle" class="secondary">Start Continuous</button>
              </div>
              <div class="scan-summary-grid">
                <div class="kv"><span>Start</span><strong id="scan-start-ro">-</strong></div>
                <div class="kv"><span>Stop</span><strong id="scan-stop-ro">-</strong></div>
                <div class="kv"><span>Points</span><strong id="scan-points-ro">-</strong></div>
              </div>
            </article>

            <article class="card">
              <h2>Chart Markers</h2>
              <label class="checkbox-line"><input id="auto-markers" type="checkbox" checked /> Auto marker (min SWR)</label>
              <div class="row">
                <button id="clear-markers" class="secondary">Clear User Markers</button>
                <button id="reset-charts" class="secondary">Reset Charts</button>
              </div>
            </article>

            <article class="card">
              <h2>Antenna Records</h2>
              <div class="row form-row sweep-apply-row">
                <label>Name<input id="record-name" type="text" placeholder="Antenna name"></label>
                <button id="record-save">Save Current</button>
              </div>
              <div class="row">
                <div id="record-dropzone" class="dropzone" tabindex="0">Drop JSON here</div>
                <button id="record-export" class="secondary">Export JSON</button>
              </div>
              <button id="record-live" class="secondary record-select record-live-select">
                <span class="record-name">Live View</span>
                <span class="record-meta">Current VNA stream</span>
              </button>
              <input id="record-import" type="file" accept=".json,application/json" multiple hidden />
              <div id="record-list" class="record-list"></div>
              <p class="muted" id="record-status"></p>
            </article>

            <article class="card diagnostics debug-only">
              <h2>Diagnostics</h2>
              <label class="checkbox-line diag-toggle">
                <input id="diag-poll-quiet" type="checkbox" />
                Pause all activity (idle sync)
              </label>
              <p class="muted">Stops automatic sweep/cal/vbat/edelay background updates.</p>
              <div class="row diag-row">
                <input id="diag-command" type="text" value="help" />
                <button id="diag-run">Run</button>
                <button id="diag-data0" class="secondary">Data 0</button>
                <button id="diag-clear" class="secondary">Clear</button>
              </div>
              <pre id="diag-output" class="diag-output"></pre>
            </article>
          </aside>

          <section class="right-panel">
            <section id="chart-grid" class="chart-grid"></section>

            <section class="debug-dual-row">
              <article class="card diagnostics">
                <div class="comms-head">
                  <h2>Comms</h2>
                  <button id="comm-clear" class="secondary">Clear</button>
                </div>
                <p class="muted">Live PC ↔ VNA serial stream</p>
                <div id="comm-output" class="diag-output comm-output"></div>
              </article>

              <article class="card diagnostics">
                <div class="comms-head">
                  <h2>Data 0 Buffer</h2>
                  <span class="muted" id="data0-meta">No data</span>
                </div>
                <p class="muted">Read from Diagnostics -> Data 0 (no new scan).</p>
                <div class="data0-table-wrap">
                  <table class="data0-table">
                    <thead>
                      <tr>
                        <th>Freq (Hz)</th>
                        <th>Re</th>
                        <th>Im</th>
                      </tr>
                    </thead>
                    <tbody id="data0-table-body">
                      <tr class="data0-empty-row">
                        <td colspan="3">No data 0 capture yet.</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </article>
            </section>
          </section>
        </section>
      </div>
    `;

    const calTooltip = this.$("#cal-help-tooltip");
    if (calTooltip) {
      calTooltip.textContent = CALIBRATION_HELP_TEXT;
    }

    const calHost = this.$("#cal-buttons");
    for (const step of CALIBRATION_STEPS) {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.step = step;
      button.className = "secondary cal-step-btn";
      button.textContent = step.toUpperCase();
      button.title = CALIBRATION_STEP_HINTS[step] ?? "";
      calHost.append(button);
    }

    const recallHost = this.$("#recall-buttons");
    for (let slot = 0; slot <= 6; slot += 1) {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.slot = String(slot);
      button.className = "secondary";
      button.textContent = `R${slot}`;
      recallHost.append(button);
    }

    const saveHost = this.$("#save-slot-buttons");
    for (let slot = 0; slot <= 6; slot += 1) {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.saveSlot = String(slot);
      button.textContent = `S${slot}`;
      saveHost.append(button);
    }

    this.$("#sweep-start").value = this.profile.sweep.startHz;
    this.$("#sweep-stop").value = this.profile.sweep.stopHz;
    this.$("#sweep-points").value = String(this.profile.sweep.points);
    this.$("#edelay-ps").value = this.profile.edelayPs ?? 0;
    this.$("#auto-markers").checked = this.profile.autoMarkers ?? true;
    this.$("#record-name").placeholder = this.nextRecordName();

    this.renderChartGrid();
    this.renderRecordList();
    this.renderData0Table();
  }

  bindThemeMedia() {
    if (!this.themeMediaQuery) {
      return;
    }
    if (typeof this.themeMediaQuery.addEventListener === "function") {
      this.themeMediaQuery.addEventListener("change", this.themeMediaHandler);
      return;
    }
    if (typeof this.themeMediaQuery.addListener === "function") {
      this.themeMediaQuery.addListener(this.themeMediaHandler);
    }
  }

  unbindThemeMedia() {
    if (!this.themeMediaQuery) {
      return;
    }
    if (typeof this.themeMediaQuery.removeEventListener === "function") {
      this.themeMediaQuery.removeEventListener("change", this.themeMediaHandler);
      return;
    }
    if (typeof this.themeMediaQuery.removeListener === "function") {
      this.themeMediaQuery.removeListener(this.themeMediaHandler);
    }
  }

  normalizeThemeMode(mode) {
    return THEME_MODES.has(mode) ? mode : "system";
  }

  resolveTheme(mode) {
    if (mode === "dark" || mode === "light") {
      return mode;
    }
    return this.themeMediaQuery?.matches ? "dark" : "light";
  }

  syncThemeButtons() {
    const active = this.normalizeThemeMode(this.profile.themeMode);
    for (const button of this.shadowRoot.querySelectorAll(".theme-btn")) {
      button.classList.toggle("active", button.dataset.themeMode === active);
    }
  }

  applyTheme() {
    this.profile.themeMode = this.normalizeThemeMode(this.profile.themeMode);
    this.resolvedTheme = this.resolveTheme(this.profile.themeMode);
    const app = this.shadowRoot.querySelector(".app");
    if (app) {
      app.dataset.theme = this.resolvedTheme;
      app.dataset.themeMode = this.profile.themeMode;
    }
    if (document?.body) {
      document.body.dataset.theme = this.resolvedTheme;
      document.body.dataset.themeMode = this.profile.themeMode;
    }
    this.syncThemeButtons();
  }

  applyDebugMode() {
    const app = this.shadowRoot.querySelector(".app");
    if (!app) {
      return;
    }
    app.classList.toggle("debug-mode", this.debugMode);
    const status = this.$("#status-debug");
    if (status) {
      status.textContent = this.debugMode ? "on" : "off";
    }
    const toggle = this.$("#debug-mode-toggle");
    if (toggle) {
      toggle.checked = this.debugMode;
    }
  }

  syncControlInputsFromState() {
    const sweep = this.state?.sweep ?? {};
    const startHz = Number(sweep.startHz);
    const stopHz = Number(sweep.stopHz);
    const points = Number(sweep.points);
    const edelayPs = Math.round(Number(this.state?.display?.edelayPs ?? 0));

    if (Number.isFinite(startHz) && startHz !== this.uiShadow.sweepStartHz) {
      this.uiShadow.sweepStartHz = startHz;
      this.$("#sweep-start").value = startHz;
    }
    if (Number.isFinite(stopHz) && stopHz !== this.uiShadow.sweepStopHz) {
      this.uiShadow.sweepStopHz = stopHz;
      this.$("#sweep-stop").value = stopHz;
    }
    if (Number.isFinite(points) && points !== this.uiShadow.sweepPoints) {
      this.uiShadow.sweepPoints = points;
      this.$("#sweep-points").value = String(points);
    }
    if (Number.isFinite(edelayPs) && edelayPs !== this.uiShadow.edelayPs) {
      this.uiShadow.edelayPs = edelayPs;
      this.$("#edelay-ps").value = edelayPs;
    }
  }

  getActiveRecord() {
    if (!this.activeRecordId) {
      return null;
    }
    return this.antennaRecords.find((record) => record.id === this.activeRecordId) ?? null;
  }

  getActiveTraceFrame() {
    return this.getActiveRecord()?.traceFrame ?? this.state?.traceFrame ?? {
      frequencies: [],
      samples: [],
      timestamp: 0
    };
  }

  canSaveCurrentRecord() {
    const frame = this.state?.traceFrame;
    return Boolean(
      frame?.frequencies?.length
      && frame?.samples?.length
      && frame.frequencies.length === frame.samples.length
    );
  }

  nextRecordName() {
    return `Antenna ${this.antennaRecords.length + 1}`;
  }

  updateRecordStatus() {
    const status = this.$("#record-status");
    if (!status) {
      return;
    }
    const active = this.getActiveRecord();
    const viewing = active ? `Viewing: ${active.name}` : "Viewing: live data";
    status.textContent = `${viewing} | ${this.antennaRecords.length} saved`;

    const liveBtn = this.$("#record-live");
    if (liveBtn) {
      liveBtn.classList.toggle("active", !active);
    }
  }

  renderRecordList() {
    const host = this.$("#record-list");
    if (!host) {
      return;
    }
    host.innerHTML = "";

    if (this.antennaRecords.length === 0) {
      const empty = document.createElement("p");
      empty.className = "muted";
      empty.textContent = "No saved antenna records yet.";
      host.append(empty);
      this.updateRecordStatus();
      return;
    }

    for (const record of this.antennaRecords) {
      const row = document.createElement("div");
      row.className = "record-row";

      const select = document.createElement("button");
      select.type = "button";
      select.className = "secondary record-select";
      select.dataset.recordId = record.id;
      if (record.id === this.activeRecordId) {
        select.classList.add("active");
      }

      const name = document.createElement("span");
      name.className = "record-name";
      name.textContent = record.name;
      const stamp = formatRecordTime(record.createdAt);
      const date = document.createElement("span");
      date.className = "record-date";
      date.textContent = stamp;
      date.title = record.createdAt ?? "";
      const head = document.createElement("span");
      head.className = "record-head";
      head.append(name, date);

      const meta = document.createElement("span");
      meta.className = "record-meta";
      const start = Number(record.sweep?.startHz);
      const stop = Number(record.sweep?.stopHz);
      const range = Number.isFinite(start) && Number.isFinite(stop)
        ? `${formatHz(start)} -> ${formatHz(stop)}`
        : "";
      const pointText = `${record.sweep?.points ?? "-"} pts`;
      meta.textContent = [range, pointText].filter(Boolean).join(" • ");
      select.append(head, meta);

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "danger record-delete";
      remove.dataset.recordId = record.id;
      remove.title = `Delete ${record.name}`;
      remove.setAttribute("aria-label", `Delete ${record.name}`);
      remove.textContent = "🗑";

      row.append(select, remove);
      host.append(row);
    }

    this.updateRecordStatus();
  }

  setActiveRecord(recordId = null) {
    this.activeRecordId = this.antennaRecords.some((record) => record.id === recordId) ? recordId : null;
    this.hoverIndex = null;
    this.renderRecordList();
    this.applyCapabilityState();
    this.refreshCharts();
  }

  buildLiveRecord(name) {
    if (!this.canSaveCurrentRecord()) {
      throw new Error("No live trace data to save yet");
    }
    const frame = this.state.traceFrame;
    const raw = {
      id: createAntennaRecordId(),
      name,
      createdAt: new Date().toISOString(),
      sweep: {
        startHz: this.state.sweep.startHz,
        stopHz: this.state.sweep.stopHz,
        points: this.state.sweep.points
      },
      display: {
        edelayPs: this.state.display?.edelayPs ?? 0
      },
      traceFrame: {
        frequencies: [...frame.frequencies],
        samples: frame.samples.map((sample) => ({ re: sample.re, im: sample.im })),
        timestamp: Date.now()
      }
    };
    const record = coerceAntennaRecord(raw, {
      fallbackName: this.nextRecordName(),
      idFactory: createAntennaRecordId
    });
    if (!record) {
      throw new Error("Failed to build a valid antenna record");
    }
    return record;
  }

  saveCurrentRecord() {
    const input = this.$("#record-name");
    const fallback = this.nextRecordName();
    const name = String(input?.value ?? "").trim() || fallback;
    const record = this.buildLiveRecord(name);
    this.antennaRecords.unshift(record);
    saveAntennaRecords(this.antennaRecords);
    if (input) {
      input.value = "";
      input.placeholder = this.nextRecordName();
    }
    this.setActiveRecord(record.id);
  }

  exportRecordsJson() {
    if (this.antennaRecords.length === 0) {
      throw new Error("No antenna records to export");
    }
    const payload = {
      exportedAt: new Date().toISOString(),
      app: "NanoVNA-F Web Console",
      records: this.antennaRecords
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    downloadBlob(blob, `nanovna-antennas-${stamp}.json`);
  }

  mergeImportedRecords(payload) {
    const sourceRecords = recordsFromImportPayload(payload);
    const existingIds = new Set(this.antennaRecords.map((record) => record.id));
    let added = 0;

    for (let i = 0; i < sourceRecords.length; i += 1) {
      const normalized = coerceAntennaRecord(sourceRecords[i], {
        fallbackName: `Imported ${this.antennaRecords.length + added + 1}`,
        idFactory: createAntennaRecordId
      });
      if (!normalized) {
        continue;
      }
      while (existingIds.has(normalized.id)) {
        normalized.id = createAntennaRecordId();
      }
      existingIds.add(normalized.id);
      this.antennaRecords.push(normalized);
      added += 1;
    }

    return added;
  }

  async importRecordFiles(fileList) {
    const files = Array.from(fileList ?? []);
    if (files.length === 0) {
      return;
    }

    let added = 0;
    let failed = 0;
    for (const file of files) {
      try {
        const payload = JSON.parse(await file.text());
        added += this.mergeImportedRecords(payload);
      } catch {
        failed += 1;
      }
    }

    if (added > 0) {
      saveAntennaRecords(this.antennaRecords);
      this.$("#record-name").placeholder = this.nextRecordName();
      this.renderRecordList();
      this.applyCapabilityState();
      this.refreshCharts();
      return;
    }

    if (failed > 0) {
      throw new Error("No valid antenna records were imported");
    }
    throw new Error("No antenna records found in imported JSON");
  }

  deleteRecord(recordId) {
    const idx = this.antennaRecords.findIndex((record) => record.id === recordId);
    if (idx < 0) {
      return;
    }
    this.antennaRecords.splice(idx, 1);
    if (this.activeRecordId === recordId) {
      this.activeRecordId = null;
    }
    saveAntennaRecords(this.antennaRecords);
    this.$("#record-name").placeholder = this.nextRecordName();
    this.renderRecordList();
    this.applyCapabilityState();
    this.refreshCharts();
  }

  markerColors() {
    if (this.resolvedTheme === "light") {
      return {
        user: "#136b95",
        autoSwr: "#ae6a00"
      };
    }
    return {
      user: "#9bf6ff",
      autoSwr: "#ffd166"
    };
  }

  setCaptureBusy(busy) {
    this.captureBusy = Boolean(busy);
    const shot = this.$("#shot-btn");
    if (!shot) {
      return;
    }
    shot.classList.toggle("loading", this.captureBusy);
    shot.textContent = this.captureBusy ? "Capturing..." : "Capture PNG";
  }

  setSingleScanBusy(busy) {
    this.singleScanBusy = Boolean(busy);
    const button = this.$("#single-scan-btn");
    if (button) {
      button.classList.toggle("loading", this.singleScanBusy);
      button.textContent = this.singleScanBusy ? "Sweeping..." : "Single Sweep";
    }
    this.applyCapabilityState();
  }

  setRecallBusy(slot = null) {
    this.recallBusySlot = Number.isInteger(slot) ? slot : null;
    for (const button of this.shadowRoot.querySelectorAll("#recall-buttons button[data-slot]")) {
      const slotIndex = Number(button.dataset.slot);
      button.classList.toggle("loading", this.recallBusySlot !== null && slotIndex === this.recallBusySlot);
    }
    this.applyCapabilityState();
  }

  setCalibrationBusy(step = null) {
    this.calibrationBusyStep = step;
    this.applyCapabilityState();
  }

  setCalibrationHelpOpen(open) {
    const wrap = this.$(".inline-help-wrap");
    const button = this.$("#cal-help");
    const tip = this.$("#cal-help-tooltip");
    if (!wrap || !button || !tip) {
      return;
    }
    const nextOpen = Boolean(open);
    wrap.classList.toggle("open", nextOpen);
    button.setAttribute("aria-expanded", nextOpen ? "true" : "false");
  }

  bindEvents() {
    this.$(".theme-switch").addEventListener("click", (event) => {
      const button = event.target.closest("button[data-theme-mode]");
      if (!button) {
        return;
      }
      const nextMode = this.normalizeThemeMode(button.dataset.themeMode);
      if (nextMode === this.profile.themeMode) {
        return;
      }
      this.profile.themeMode = nextMode;
      saveProfile(this.profile);
      this.applyTheme();
      this.refreshCharts();
    });

    this.$("#debug-mode-toggle").addEventListener("change", (event) => {
      this.debugMode = Boolean(event.target.checked);
      this.applyDebugMode();
      this.appendDiag(`[debug] ${this.debugMode ? "enabled" : "disabled"}\n`);
    });

    const calHelpWrap = this.$(".inline-help-wrap");
    const calHelpButton = this.$("#cal-help");
    if (calHelpWrap && calHelpButton) {
      calHelpButton.addEventListener("click", (event) => {
        event.preventDefault();
        const open = !calHelpWrap.classList.contains("open");
        this.setCalibrationHelpOpen(open);
      });
      this.calHelpOutsideHandler = (event) => {
        if (!calHelpWrap.classList.contains("open")) {
          return;
        }
        const path = typeof event.composedPath === "function" ? event.composedPath() : [];
        if (path.includes(calHelpWrap)) {
          return;
        }
        this.setCalibrationHelpOpen(false);
      };
      this.calHelpKeyHandler = (event) => {
        if (event.key !== "Escape" || !calHelpWrap.classList.contains("open")) {
          return;
        }
        this.setCalibrationHelpOpen(false);
        calHelpButton.focus();
      };
      document.addEventListener("pointerdown", this.calHelpOutsideHandler, true);
      window.addEventListener("keydown", this.calHelpKeyHandler, true);
    }

    this.$("#connect-toggle").addEventListener("click", async () => {
      try {
        if (this.state?.connection === "connected") {
          await this.session.disconnect();
        } else if (this.state?.connection !== "connecting") {
          await this.session.connect();
        }
      } catch (error) {
        this.notifyError(error);
      }
    });

    this.$("#acq-toggle").addEventListener("click", async () => {
      try {
        if (this.state?.acquisition?.mode === "continuous") {
          await this.session.stopContinuousScan();
        } else {
          await this.session.startContinuousScan();
        }
      } catch (error) {
        this.notifyError(error);
      }
    });

    this.$("#single-scan-btn").addEventListener("click", async () => {
      if (this.singleScanBusy || this.recallBusySlot !== null) {
        return;
      }
      this.setSingleScanBusy(true);
      try {
        await this.session.singleScan();
      } catch (error) {
        this.notifyError(error);
      } finally {
        this.setSingleScanBusy(false);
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
      if (this.captureBusy) {
        return;
      }
      this.setCaptureBusy(true);
      this.applyCapabilityState();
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
      } finally {
        this.setCaptureBusy(false);
        this.applyCapabilityState();
      }
    });

    this.$("#record-save").addEventListener("click", () => {
      try {
        this.saveCurrentRecord();
      } catch (error) {
        this.notifyError(error);
      }
    });

    this.$("#record-live").addEventListener("click", () => {
      this.setActiveRecord(null);
    });

    this.$("#record-export").addEventListener("click", () => {
      try {
        this.exportRecordsJson();
      } catch (error) {
        this.notifyError(error);
      }
    });

    this.$("#record-name").addEventListener("keydown", (event) => {
      if (event.key !== "Enter") {
        return;
      }
      event.preventDefault();
      this.$("#record-save").click();
    });

    const importInput = this.$("#record-import");
    const dropzone = this.$("#record-dropzone");

    dropzone.addEventListener("click", () => importInput.click());
    dropzone.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") {
        return;
      }
      event.preventDefault();
      importInput.click();
    });

    dropzone.addEventListener("dragenter", (event) => {
      event.preventDefault();
      dropzone.classList.add("dragover");
    });
    dropzone.addEventListener("dragover", (event) => {
      event.preventDefault();
      dropzone.classList.add("dragover");
    });
    dropzone.addEventListener("dragleave", (event) => {
      event.preventDefault();
      if (!dropzone.contains(event.relatedTarget)) {
        dropzone.classList.remove("dragover");
      }
    });
    dropzone.addEventListener("drop", async (event) => {
      event.preventDefault();
      dropzone.classList.remove("dragover");
      const files = event.dataTransfer?.files;
      if (!files?.length) {
        return;
      }
      try {
        await this.importRecordFiles(files);
      } catch (error) {
        this.notifyError(error);
      }
    });

    importInput.addEventListener("change", async () => {
      try {
        await this.importRecordFiles(importInput.files);
      } catch (error) {
        this.notifyError(error);
      } finally {
        importInput.value = "";
      }
    });

    this.$("#record-list").addEventListener("click", (event) => {
      const deleteButton = event.target.closest(".record-delete");
      if (deleteButton?.dataset.recordId) {
        this.deleteRecord(deleteButton.dataset.recordId);
        return;
      }
      const selectButton = event.target.closest(".record-select");
      if (selectButton?.dataset.recordId) {
        this.setActiveRecord(selectButton.dataset.recordId);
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
      if (!button || this.calibrationBusyStep) {
        return;
      }
      try {
        this.setCalibrationBusy(button.dataset.step);
        await this.session.runCalibrationStep(button.dataset.step);
      } catch (error) {
        this.notifyError(error);
      } finally {
        this.setCalibrationBusy(null);
      }
    });

    this.$("#save-slot-buttons").addEventListener("click", async (event) => {
      const button = event.target.closest("button[data-save-slot]");
      if (!button) {
        return;
      }
      const slot = Number(button.dataset.saveSlot);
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
      if (!button || this.recallBusySlot !== null || this.singleScanBusy) {
        return;
      }
      const slot = Number(button.dataset.slot);
      this.profile.slot = slot;
      saveProfile(this.profile);
      this.setRecallBusy(slot);
      try {
        await this.session.recallCalibration(slot);
        const activeSweep = this.state?.sweep;
        if (activeSweep) {
          this.profile.sweep = {
            startHz: activeSweep.startHz,
            stopHz: activeSweep.stopHz,
            points: activeSweep.points
          };
        }
        const edelayPs = Math.round(Number(this.state?.display?.edelayPs));
        if (Number.isFinite(edelayPs)) {
          this.profile.edelayPs = edelayPs;
        }
        saveProfile(this.profile);
        this.setSingleScanBusy(true);
        await this.session.singleScan();
      } catch (error) {
        this.notifyError(error);
      } finally {
        this.setSingleScanBusy(false);
        this.setRecallBusy(null);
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

    this.$("#diag-data0").addEventListener("click", async () => {
      try {
        const trace = await this.session.readDataBufferTrace();
        this.data0Rows = trace.samples.map((sample, index) => ({
          freqHz: trace.frequencies?.[index] ?? Number.NaN,
          re: sample.re,
          im: sample.im
        }));
        this.data0LastAt = Date.now();
        this.renderData0Table();
        if (this.activeRecordId) {
          this.setActiveRecord(null);
        }
        this.appendDiag(`[data 0] loaded ${trace.samples.length} samples from VNA buffer\n`);
      } catch (error) {
        this.appendDiag(`$ data 0\n[error] ${error.message}\n`);
        this.notifyError(error);
      }
    });

    this.$("#diag-poll-quiet").addEventListener("change", (event) => {
      this.session.setBackgroundPollingSuppressed(Boolean(event.target.checked));
    });

    this.$("#diag-clear").addEventListener("click", () => {
      this.$("#diag-output").textContent = "";
    });

    this.$("#comm-clear").addEventListener("click", () => {
      this.$("#comm-output").textContent = "";
    });
  }

  renderData0Table() {
    const body = this.$("#data0-table-body");
    const meta = this.$("#data0-meta");
    if (!body || !meta) {
      return;
    }

    if (!this.data0Rows.length) {
      body.innerHTML = `
        <tr class="data0-empty-row">
          <td colspan="3">No data 0 capture yet.</td>
        </tr>
      `;
      meta.textContent = "No data";
      return;
    }

    body.innerHTML = this.data0Rows.map((row) => {
      const freq = Number.isFinite(row.freqHz) ? Math.round(row.freqHz) : "-";
      const re = Number.isFinite(row.re) ? row.re.toFixed(9) : "-";
      const im = Number.isFinite(row.im) ? row.im.toFixed(9) : "-";
      return `<tr><td>${freq}</td><td>${re}</td><td>${im}</td></tr>`;
    }).join("");

    const stamp = this.data0LastAt
      ? new Date(this.data0LastAt).toLocaleTimeString()
      : "-";
    meta.textContent = `${this.data0Rows.length} pts @ ${stamp}`;
  }

  renderChartGrid() {
    const host = this.$("#chart-grid");
    host.innerHTML = "";
    this.hoverIndex = null;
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
            <button class="slot-remove danger">🗑</button>
          </div>
          <div class="chart-tooltip hidden"></div>
          <canvas class="slot-canvas" width="1200" height="840"></canvas>
          <div class="chart-marker-readout"></div>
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
          const frame = this.getActiveTraceFrame();
          const rect = canvas.getBoundingClientRect();
          const x = ((event.clientX - rect.left) / rect.width) * canvas.width;
          const count = frame?.frequencies?.length ?? 0;
          if (count < 2) {
            return;
          }
          const index = traceIndexFromCanvasX(canvas, count, x);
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
    const frame = this.getActiveTraceFrame();
    if (!type || !frame?.samples?.length) {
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
    const idx = traceIndexFromCanvasX(canvas, frame.frequencies.length, x);
    if (this.hoverIndex !== idx) {
      this.hoverIndex = idx;
      this.refreshCharts();
    }

    const freq = frame.frequencies[idx];
    const sample = frame.samples[idx];
    const lines = [`${formatHz(freq)}`];

    if (type === "smith" || type === "polar") {
      const g = toReflectionCoefficient(sample);
      lines.push(`Γ ${g.re.toFixed(3)} ${g.im >= 0 ? "+" : ""}${g.im.toFixed(3)}j`);
      lines.push(...formatSmithImpedance(sample, freq).split(" | "));
    } else if (type === "delay") {
      const ds = buildDelaySeries(frame);
      const d = ds[Math.max(0, Math.min(ds.length - 1, idx))];
      lines.push(`DELAY ${d ? d.y.toFixed(2) : "-"} ns`);
    } else {
      const s = buildTraceSeries(frame, type);
      const v = s[idx]?.y;
      lines.push(`${chartLabel(type).toUpperCase()} ${formatValueForChart(type, v)}`);
    }

    tip.textContent = lines.join("\n");
    tip.classList.remove("hidden");
    const tipWidth = Math.max(120, tip.offsetWidth || 260);
    const tipHeight = Math.max(26, tip.offsetHeight || 26);
    tip.style.left = `${Math.max(8, Math.min(rect.width - tipWidth - 8, event.clientX - rect.left + 10))}px`;
    tip.style.top = `${Math.max(8, Math.min(rect.height - tipHeight - 8, event.clientY - rect.top + 10))}px`;
  }

  hideSlotTooltip(slot) {
    const tip = this.shadowRoot.querySelector(`.chart-card[data-slot="${slot}"] .chart-tooltip`);
    if (tip) {
      tip.classList.add("hidden");
    }
    if (this.hoverIndex !== null) {
      this.hoverIndex = null;
      this.refreshCharts();
    }
  }

  buildMarkers() {
    const markers = [];
    const frame = this.getActiveTraceFrame();
    const samples = frame?.samples ?? [];
    const auto = [];
    const colors = this.markerColors();

    if (!samples.length) {
      return markers;
    }

    if (this.profile.autoMarkers !== false) {
      const swrValues = samples.map((sample) => toSwr(sample));
      auto.push({
        index: getMinIndex(swrValues),
        label: "MIN SWR",
        badge: "MIN",
        metric: "swr",
        kind: "auto",
        color: colors.autoSwr
      });
    }

    this.userMarkers = this.userMarkers.filter((index) => Number.isInteger(index) && index >= 0 && index < samples.length);
    let markerNumber = 1;
    this.userMarkers.forEach((index) => {
      markers.push({
        index,
        label: String(markerNumber),
        badge: String(markerNumber),
        kind: "user",
        color: colors.user
      });
      markerNumber += 1;
    });

    markers.push(...auto);
    const badgeStacks = new Map();
    markers.forEach((marker) => {
      const list = badgeStacks.get(marker.index);
      if (list) {
        list.push(marker);
      } else {
        badgeStacks.set(marker.index, [marker]);
      }
    });
    for (const list of badgeStacks.values()) {
      const total = list.length;
      list.forEach((marker, stackIndex) => {
        marker.badgeStackIndex = stackIndex;
        marker.badgeStackTotal = total;
      });
    }
    return markers;
  }

  markerVisibleForType(marker, type) {
    if (!marker || marker.kind !== "auto") {
      return true;
    }
    return true;
  }

  buildMarkerReadoutSpec(type, frame, markers) {
    if (!markers.length || !frame?.frequencies?.length || !frame?.samples?.length) {
      return {
        headers: [],
        rows: []
      };
    }

    if (type === "smith" || type === "polar") {
      return {
        headers: [
          { key: "marker", label: "Marker" },
          { key: "gammaRe", label: "Γ Re" },
          { key: "gammaIm", label: "Γ Im" },
          { key: "r", label: "R (Ω)" },
          { key: "x", label: "X (Ω)" },
          { key: "aux", label: "C/L" },
          { key: "freq", label: "Freq" }
        ],
        rows: markers
          .filter((marker) => marker.index >= 0 && marker.index < frame.samples.length)
          .map((marker) => {
            const freq = frame.frequencies[marker.index] ?? 0;
            const point = frame.samples[marker.index];
            const gamma = toReflectionCoefficient(point);
            const parts = formatSmithReadout(point, freq);
            return {
              marker: marker.badge ?? marker.label,
              gammaRe: Number.isFinite(gamma.re) ? gamma.re.toFixed(4) : "-",
              gammaIm: Number.isFinite(gamma.im) ? `${gamma.im.toFixed(4)}j` : "-",
              r: parts.rValueText,
              x: parts.xValueText,
              aux: parts.auxValueText || "-",
              freq: formatHz(freq)
            };
          })
      };
    }

    if (type === "delay") {
      const series = buildDelaySeries(frame);
      return {
        headers: [
          { key: "marker", label: "Marker" },
          { key: "value", label: chartLabel(type).toUpperCase() },
          { key: "freq", label: "Freq" }
        ],
        rows: markers
          .map((marker) => {
            const idx = Math.max(0, Math.min(series.length - 1, marker.index));
            const point = series[idx];
            if (!point) {
              return null;
            }
            return {
              marker: marker.badge ?? marker.label,
              value: formatValueForChart(type, point.y),
              freq: formatHz(point.x)
            };
          })
          .filter(Boolean)
      };
    }

    const series = buildTraceSeries(frame, type);
    return {
      headers: [
        { key: "marker", label: "Marker" },
        { key: "value", label: chartLabel(type).toUpperCase() },
        { key: "freq", label: "Freq" }
      ],
      rows: markers
        .filter((marker) => marker.index >= 0 && marker.index < series.length)
        .map((marker) => {
          const point = series[marker.index];
          return {
            marker: marker.badge ?? marker.label,
            value: formatValueForChart(type, point?.y),
            freq: formatHz(point?.x ?? 0)
          };
        })
    };
  }

  renderChartMarkerReadout(slot, type, frame, markers) {
    const host = this.shadowRoot.querySelector(`.chart-card[data-slot="${slot}"] .chart-marker-readout`);
    if (!host) {
      return;
    }
    const spec = this.buildMarkerReadoutSpec(type, frame, markers);
    host.textContent = "";
    if (!spec.rows.length) {
      const empty = document.createElement("div");
      empty.className = "chart-marker-empty";
      empty.textContent = "No markers";
      host.append(empty);
      return;
    }
    const table = document.createElement("table");
    table.className = "chart-marker-table";
    const colGroup = document.createElement("colgroup");
    for (const header of spec.headers) {
      const col = document.createElement("col");
      col.className = `marker-col-${header.key}`;
      colGroup.append(col);
    }
    table.append(colGroup);
    const head = document.createElement("thead");
    const headRow = document.createElement("tr");
    for (const header of spec.headers) {
      const cell = document.createElement("th");
      cell.className = `marker-col-${header.key}`;
      cell.textContent = header.label;
      headRow.append(cell);
    }
    head.append(headRow);
    table.append(head);

    const body = document.createElement("tbody");
    for (const row of spec.rows) {
      const tr = document.createElement("tr");
      for (const header of spec.headers) {
        const td = document.createElement("td");
        td.className = `marker-col-${header.key}`;
        td.textContent = row[header.key] ?? "-";
        tr.append(td);
      }
      body.append(tr);
    }
    table.append(body);
    host.append(table);
  }

  refresh() {
    if (!this.state) {
      return;
    }

    this.$("#status-connection").textContent = this.state.connection;
    this.$("#status-model").textContent = this.state.deviceInfo?.model ?? "-";
    this.$("#status-fw").textContent = this.state.deviceInfo?.fwVersion ?? "-";
    this.$("#status-vbat").textContent = Number.isFinite(this.state.power?.voltageV)
      ? `${this.state.power.voltageV.toFixed(2)} V`
      : "-";
    const acquisition = this.state.acquisition ?? {};
    const acqMode = acquisition.mode === "continuous" ? "continuous" : "idle";
    const acqScans = Number.isFinite(acquisition.scansCompleted) ? acquisition.scansCompleted : 0;
    this.$("#status-acq").textContent = `${acqMode} (${acqScans})`;
    this.$("#status-error").textContent = this.state.error ?? "";
    this.$("#acq-toggle").textContent = acqMode === "continuous" ? "Stop Continuous" : "Start Continuous";
    this.$("#connect-toggle").textContent = this.state.connection === "connected"
      ? "Disconnect"
      : this.state.connection === "connecting"
        ? "Connecting..."
        : "Connect";
    this.$("#connect-toggle").classList.toggle("secondary", this.state.connection === "connected");
    if (this.state.connection !== this.lastConnection) {
      if (this.state.connection !== "connected") {
        this.uiShadow.sweepStartHz = null;
        this.uiShadow.sweepStopHz = null;
        this.uiShadow.sweepPoints = null;
        this.uiShadow.edelayPs = null;
      }
      this.lastConnection = this.state.connection;
    }

    this.syncControlInputsFromState();

    this.$("#sweep-summary").textContent = `${formatHz(this.state.sweep.startHz)} -> ${formatHz(this.state.sweep.stopHz)}, ${this.state.sweep.points} pts`;
    this.$("#scan-start-ro").textContent = formatHz(this.state.sweep.startHz);
    this.$("#scan-stop-ro").textContent = formatHz(this.state.sweep.stopHz);
    this.$("#scan-points-ro").textContent = `${this.state.sweep.points}`;

    const cal = this.state.calibration;
    this.$("#cal-status").textContent = formatCalibrationSummary(cal);

    for (const button of this.shadowRoot.querySelectorAll("#cal-buttons button")) {
      const step = button.dataset.step;
      const done = cal.completedSteps.includes(step);
      button.classList.toggle("active", done);
      button.classList.toggle("done", done);
    }

    this.$("#diag-poll-quiet").checked = Boolean(this.state.backgroundPollingSuppressed);

    this.updateRecordStatus();
    this.applyCapabilityState();
    this.refreshCharts();
  }

  applyCapabilityState() {
    const connected = this.state.connection === "connected";
    const connecting = this.state.connection === "connecting";
    const continuous = this.state.acquisition?.mode === "continuous";
    const scanAvailable = featureAvailable(this.state, "scan");
    const captureAvailable = featureAvailable(this.state, "capture");
    const sweepAvailable = featureAvailable(this.state, "sweep");
    const edelayAvailable = featureAvailable(this.state, "edelay");
    const calAvailable = featureAvailable(this.state, "cal");
    const saveAvailable = featureAvailable(this.state, "save");
    const recallAvailable = featureAvailable(this.state, "recall");
    const dataAvailable = featureAvailable(this.state, "data");
    const scanBusy = continuous || this.singleScanBusy || this.recallBusySlot !== null;
    const calibrationBlocked = scanBusy;
    const sweepLockedByCalibration = Boolean(this.state.calibration?.active);
    const sweepInputsLocked = !connected
      || !sweepAvailable
      || calibrationBlocked
      || sweepLockedByCalibration
      || Boolean(this.calibrationBusyStep);

    const calibrationCard = this.$("#calibration-card");
    if (calibrationCard) {
      calibrationCard.classList.toggle("is-disabled", calibrationBlocked);
    }

    this.$("#connect-toggle").disabled = connecting || this.captureBusy || this.singleScanBusy || this.recallBusySlot !== null;
    this.$("#shot-btn").disabled = !connected || !captureAvailable || this.captureBusy || scanBusy;
    this.$("#acq-toggle").disabled = !connected
      || !scanAvailable
      || this.captureBusy
      || this.singleScanBusy
      || this.recallBusySlot !== null;
    this.$("#single-scan-btn").disabled = !connected
      || !scanAvailable
      || continuous
      || this.captureBusy
      || this.singleScanBusy
      || this.recallBusySlot !== null;

    this.$("#apply-edelay").disabled = !connected || !edelayAvailable || scanBusy;
    this.$("#edelay-ps").disabled = !connected || !edelayAvailable || scanBusy;

    this.$("#sweep-start").disabled = sweepInputsLocked;
    this.$("#sweep-stop").disabled = sweepInputsLocked;
    this.$("#sweep-points").disabled = sweepInputsLocked;
    this.$("#apply-sweep").disabled = sweepInputsLocked;

    this.$("#cal-clear").disabled = !connected
      || !calAvailable
      || calibrationBlocked
      || Boolean(this.calibrationBusyStep);

    for (const button of this.shadowRoot.querySelectorAll("#cal-buttons button")) {
      const isBusy = this.calibrationBusyStep && button.dataset.step === this.calibrationBusyStep;
      button.classList.toggle("loading", Boolean(isBusy));
      button.disabled = Boolean(this.calibrationBusyStep)
        || !connected
        || !calAvailable
        || calibrationBlocked;
    }
    for (const button of this.shadowRoot.querySelectorAll("#save-slot-buttons button")) {
      button.disabled = !connected || !saveAvailable || calibrationBlocked;
    }
    for (const button of this.shadowRoot.querySelectorAll("#recall-buttons button")) {
      const slotIndex = Number(button.dataset.slot);
      button.classList.toggle("loading", this.recallBusySlot !== null && slotIndex === this.recallBusySlot);
      button.disabled = !connected || !recallAvailable || scanBusy || this.captureBusy;
    }

    this.$("#diag-run").disabled = !connected || scanBusy;
    this.$("#diag-command").disabled = !connected || scanBusy;
    this.$("#diag-data0").disabled = !connected || !dataAvailable || scanBusy;

    this.$("#record-save").disabled = !this.canSaveCurrentRecord();
    this.$("#record-live").disabled = false;
    this.$("#record-export").disabled = this.antennaRecords.length === 0;
  }

  refreshCharts() {
    const frame = this.getActiveTraceFrame();
    if (this.hoverIndex !== null) {
      const size = frame?.frequencies?.length ?? 0;
      if (this.hoverIndex < 0 || this.hoverIndex >= size) {
        this.hoverIndex = null;
      }
    }
    for (let i = 0; i < this.profile.chartSlots.length; i += 1) {
      this.refreshChartSlot(i);
    }
  }

  refreshChartSlot(slot) {
    const type = this.profile.chartSlots[slot];
    if (!type) {
      return;
    }
    const canvas = this.shadowRoot.querySelector(`.chart-card[data-slot="${slot}"] .slot-canvas`);
    if (!canvas) {
      return;
    }
    const frame = this.getActiveTraceFrame();
    const markers = this.buildMarkers();
    const visibleMarkers = markers.filter((marker) => this.markerVisibleForType(marker, type));
    const hoverIndex = this.hoverIndex;
    renderChart(
      canvas,
      frame,
      type,
      visibleMarkers,
      Number.isFinite(hoverIndex) ? hoverIndex : null,
      this.resolvedTheme
    );
    this.renderChartMarkerReadout(slot, type, frame, visibleMarkers);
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
    const parts = incoming.split(/\r\n|\n|\r/);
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
