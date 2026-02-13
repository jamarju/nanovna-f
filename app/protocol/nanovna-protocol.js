import { linearSpace } from "../lib/format.js";

const DEFAULT_TIMEOUT_MS = 2000;
const DEFAULT_IDLE_MS = 150;
const PROMPT_PATTERN = /(^|\n)(ch>|shell>|nanovna>)[ ]?$/i;

function parseNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function maybeBase64Blob(lines) {
  const payload = lines.map((line) => line.trim()).filter(Boolean).join("");
  if (!payload) {
    return null;
  }
  const base64Pattern = /^[A-Za-z0-9+/=]+$/;
  if (payload.length > 100 && base64Pattern.test(payload)) {
    try {
      const raw = atob(payload);
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i += 1) {
        bytes[i] = raw.charCodeAt(i);
      }
      return new Blob([bytes], { type: "image/png" });
    } catch {
      return null;
    }
  }
  return null;
}

function maybeHexBlob(lines) {
  const hex = lines
    .join(" ")
    .match(/[A-Fa-f0-9]{2}/g);
  if (!hex || hex.length < 128) {
    return null;
  }
  const bytes = new Uint8Array(hex.length);
  for (let i = 0; i < hex.length; i += 1) {
    bytes[i] = parseInt(hex[i], 16);
  }
  return new Blob([bytes], { type: "application/octet-stream" });
}

function parseComplexData(lines, config) {
  const rows = lines
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.split(/[\s,]+/).map((token) => Number(token)))
    .filter((parts) => parts.length >= 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1]));

  const points = rows.length;
  if (points === 0) {
    return {
      frequencies: [],
      samples: []
    };
  }

  const frequencies = linearSpace(config.startHz, config.stopHz, points);
  const samples = rows.map(([re, im]) => ({ re, im }));

  return {
    frequencies,
    samples
  };
}

function parseCapabilities(lines) {
  const normalized = lines.join("\n").toLowerCase();
  const has = (name) => normalized.includes(name);
  return {
    sweep: has("sweep") || has("scan"),
    data: has("data"),
    frequencies: has("frequencies"),
    capture: has("capture"),
    cal: has("cal"),
    save: has("save"),
    recall: has("recall"),
    trace: has("trace"),
    marker: has("marker")
  };
}

export class NanoVnaProtocol {
  constructor(transport, options = {}) {
    this.transport = transport;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
    this.pending = null;
    this.transport.onData((packet) => this.onPacket(packet));
  }

  onPacket(packet) {
    if (!packet || !this.pending) {
      return;
    }

    if (this.pending.mode === "binary") {
      this.pending.bytes.push(packet.bytes);
      this.armIdleTimer();
      return;
    }

    const text = packet.text ?? "";
    if (!text) {
      return;
    }

    this.pending.buffer += text;

    if (PROMPT_PATTERN.test(this.pending.buffer)) {
      this.finalizePending(true);
      return;
    }

    this.armIdleTimer();
  }

  armIdleTimer() {
    if (!this.pending) {
      return;
    }
    if (this.pending.idleTimer) {
      clearTimeout(this.pending.idleTimer);
    }
    this.pending.idleTimer = setTimeout(() => this.finalizePending(true), this.idleMs);
  }

  finalizePending(success) {
    if (!this.pending) {
      return;
    }
    const pending = this.pending;
    this.pending = null;
    clearTimeout(pending.timeoutTimer);
    if (pending.idleTimer) {
      clearTimeout(pending.idleTimer);
    }

    if (!success) {
      pending.reject(new Error(`Command timed out: ${pending.command}`));
      return;
    }

    if (pending.mode === "binary") {
      pending.resolve(this.mergeBytes(pending.bytes));
      return;
    }

    pending.resolve(this.parseResponseLines(pending.buffer, pending.command));
  }

  parseResponseLines(raw, command) {
    return raw
      .split(/\r?\n/)
      .map((line) => line.replace(/\r/g, "").trimEnd())
      .map((line) => line.replace(/^\s*(?:ch>|shell>|nanovna>)\s*/i, ""))
      .filter((line) => line.trim() !== "")
      .filter((line) => !PROMPT_PATTERN.test(line))
      .filter((line) => line.trim() !== command.trim());
  }

  mergeBytes(chunks) {
    const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }

  trimConsoleEnvelope(bytes, command) {
    const cmdBytes = new TextEncoder().encode(command);
    let start = 0;
    for (let i = 0; i <= bytes.length - cmdBytes.length; i += 1) {
      let match = true;
      for (let j = 0; j < cmdBytes.length; j += 1) {
        if (bytes[i + j] !== cmdBytes[j]) {
          match = false;
          break;
        }
      }
      if (match) {
        start = i + cmdBytes.length;
        while (start < bytes.length && (bytes[start] === 0x0d || bytes[start] === 0x0a)) {
          start += 1;
        }
        break;
      }
    }

    let end = bytes.length;
    const promptBytes = new TextEncoder().encode("ch> ");
    if (end >= promptBytes.length) {
      let tailMatch = true;
      for (let i = 0; i < promptBytes.length; i += 1) {
        if (bytes[end - promptBytes.length + i] !== promptBytes[i]) {
          tailMatch = false;
          break;
        }
      }
      if (tailMatch) {
        end -= promptBytes.length;
      }
    }

    return bytes.slice(start, end);
  }

  async exec(command, options = {}) {
    if (this.pending) {
      throw new Error("Command already in flight");
    }

    const cfg = typeof options === "number"
      ? { timeoutMs: options, allowEmptyOnTimeout: false }
      : {
        timeoutMs: options.timeoutMs ?? this.timeoutMs,
        allowEmptyOnTimeout: options.allowEmptyOnTimeout ?? false
      };

    return new Promise((resolve, reject) => {
      this.pending = {
        mode: "text",
        command,
        buffer: "",
        bytes: [],
        resolve,
        reject,
        idleTimer: null,
        timeoutTimer: setTimeout(() => {
          if (!this.pending) {
            return;
          }
          if (this.pending.buffer.trim() || cfg.allowEmptyOnTimeout) {
            this.finalizePending(true);
          } else {
            this.finalizePending(false);
          }
        }, cfg.timeoutMs)
      };
      this.transport.writeLine(command).catch((error) => {
        if (this.pending) {
          clearTimeout(this.pending.timeoutTimer);
          this.pending = null;
        }
        reject(error);
      });
    });
  }

  async execBinary(command, options = {}) {
    if (this.pending) {
      throw new Error("Command already in flight");
    }

    const timeoutMs = options.timeoutMs ?? 10_000;
    const idleMs = options.idleMs ?? 300;
    const prevIdle = this.idleMs;
    this.idleMs = idleMs;

    try {
      const bytes = await new Promise((resolve, reject) => {
        this.pending = {
          mode: "binary",
          command,
          buffer: "",
          bytes: [],
          resolve,
          reject,
          idleTimer: null,
          timeoutTimer: setTimeout(() => this.finalizePending(true), timeoutMs)
        };
        this.transport.writeLine(command).catch((error) => {
          if (this.pending) {
            clearTimeout(this.pending.timeoutTimer);
            this.pending = null;
          }
          reject(error);
        });
      });
      return this.trimConsoleEnvelope(bytes, command);
    } finally {
      this.idleMs = prevIdle;
    }
  }

  async wake() {
    await this.transport.writeLine("");
  }

  async getDeviceInfo() {
    const lines = [];
    try {
      lines.push(...await this.exec("version"));
    } catch {
    }
    try {
      lines.push(...await this.exec("info"));
    } catch {
    }

    return {
      model: lines.find((line) => /nano/i.test(line)) ?? "NanoVNA",
      fwVersion: lines.find((line) => /version/i.test(line)) ?? "unknown",
      hwVersion: lines.find((line) => /hw|hardware/i.test(line)) ?? "unknown",
      raw: lines
    };
  }

  async probeCapabilities() {
    const lines = await this.exec("help");
    return parseCapabilities(lines);
  }

  async getSweepConfig() {
    const lines = await this.exec("sweep");
    const joined = lines.join(" ");
    const numbers = joined.match(/-?\d+(?:\.\d+)?/g) ?? [];
    return {
      startHz: parseNumber(numbers[0], 1_000_000),
      stopHz: parseNumber(numbers[1], 900_000_000),
      points: parseNumber(numbers[2], 101)
    };
  }

  async setSweepConfig(config) {
    const points = Math.round(config.points);
    const start = Math.round(config.startHz);
    const stop = Math.round(config.stopHz);
    await this.exec(`sweep ${start} ${stop} ${points}`, { allowEmptyOnTimeout: true });
    return { startHz: start, stopHz: stop, points };
  }

  async readTrace(config) {
    const lines = await this.exec("data 0");
    return parseComplexData(lines, config);
  }

  async readFrequencies() {
    const lines = await this.exec("frequencies");
    return lines
      .map((line) => Number(line.trim()))
      .filter((value) => Number.isFinite(value));
  }

  async runCalibrationStep(step) {
    return this.exec(`cal ${step}`, { allowEmptyOnTimeout: true });
  }

  async saveCal(slot) {
    await this.exec(`save ${slot}`, { allowEmptyOnTimeout: true });
  }

  async recallCal(slot) {
    await this.exec(`recall ${slot}`, { allowEmptyOnTimeout: true });
  }

  async clearCal() {
    await this.exec("cal reset", { allowEmptyOnTimeout: true });
  }

  async setTraceFormat(traceIndex, format) {
    await this.exec(`trace ${traceIndex} ${format}`, { allowEmptyOnTimeout: true });
  }

  async setMarker(markerIndex, pointIndex) {
    await this.exec(`marker ${markerIndex} ${pointIndex}`, { allowEmptyOnTimeout: true });
  }

  async captureScreenshot() {
    const rawBytes = await this.execBinary("capture", { timeoutMs: 12_000, idleMs: 600 });
    if (!rawBytes?.length) {
      return new Blob([], { type: "application/octet-stream" });
    }

    const pngHeader = [0x89, 0x50, 0x4e, 0x47];
    const isPng = pngHeader.every((v, i) => rawBytes[i] === v);
    if (isPng) {
      return new Blob([rawBytes], { type: "image/png" });
    }

    const isBmp = rawBytes[0] === 0x42 && rawBytes[1] === 0x4d;
    if (isBmp) {
      return new Blob([rawBytes], { type: "image/bmp" });
    }

    const decoder = new TextDecoder("utf-8", { fatal: false });
    const textLines = decoder.decode(rawBytes).split(/\r?\n/);
    const base64Blob = maybeBase64Blob(textLines);
    if (base64Blob) {
      return base64Blob;
    }
    const hexBlob = maybeHexBlob(textLines);
    if (hexBlob) {
      return hexBlob;
    }

    return new Blob([rawBytes], { type: "application/octet-stream" });
  }
}
