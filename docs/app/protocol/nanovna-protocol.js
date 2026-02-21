import { linearSpace } from "../lib/format.js";
import { Emitter } from "../lib/emitter.js";

const DEFAULT_TIMEOUT_MS = 2000;
const DEFAULT_IDLE_MS = 150;
const PROMPT_PATTERN = /(^|[\r\n])(ch>|shell>|nanovna>)[ ]?$/i;
const TEXT_ENCODER = new TextEncoder();
const BINARY_PROMPT_PATTERNS = [
  encodeAscii("\r\nch> "),
  encodeAscii("\nch> "),
  encodeAscii("ch> "),
  encodeAscii("\r\nch>"),
  encodeAscii("\nch>"),
  encodeAscii("ch>")
];

function encodeAscii(text) {
  return TEXT_ENCODER.encode(text);
}

function startsWithBytes(bytes, prefix, offset = 0) {
  if (!bytes || !prefix || offset < 0) {
    return false;
  }
  if ((bytes.length - offset) < prefix.length) {
    return false;
  }
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[offset + i] !== prefix[i]) {
      return false;
    }
  }
  return true;
}

function endsWithBytes(bytes, suffix, end = bytes.length) {
  if (!bytes || !suffix) {
    return false;
  }
  if (end < suffix.length) {
    return false;
  }
  for (let i = 0; i < suffix.length; i += 1) {
    if (bytes[end - suffix.length + i] !== suffix[i]) {
      return false;
    }
  }
  return true;
}

function asciiByteScore(bytes) {
  let score = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i];
    if (b === 0x09 || b === 0x0a || b === 0x0d || (b >= 0x20 && b <= 0x7e)) {
      score += 1;
    }
  }
  return score;
}

function appendTailBytes(prevTail, nextChunk, maxBytes = 16) {
  const prev = prevTail ?? new Uint8Array(0);
  const next = nextChunk ?? new Uint8Array(0);
  const keep = Math.min(maxBytes, prev.length + next.length);
  if (keep === 0) {
    return new Uint8Array(0);
  }
  if (next.length >= keep) {
    return next.slice(next.length - keep);
  }
  const out = new Uint8Array(keep);
  const fromPrev = keep - next.length;
  if (fromPrev > 0) {
    out.set(prev.slice(prev.length - fromPrev), 0);
  }
  out.set(next, fromPrev);
  return out;
}

function parseNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function parseComplexSampleRows(lines, sourceLabel = "Response") {
  const rows = [];
  const errors = [];

  for (const rawLine of lines) {
    const line = String(rawLine ?? "").trim();
    if (!line) {
      continue;
    }
    if (/^usage:/i.test(line) || /sweep points exceeds range/i.test(line)) {
      errors.push(line);
      continue;
    }
    const tokens = line.split(/[\s,]+/);
    if (tokens.length < 2) {
      errors.push(line);
      continue;
    }
    const re = Number(tokens[0]);
    const im = Number(tokens[1]);
    if (!Number.isFinite(re) || !Number.isFinite(im)) {
      errors.push(line);
      continue;
    }
    rows.push({ re, im });
  }

  if (errors.length > 0) {
    throw new Error(`${sourceLabel} failed: ${errors[0]}`);
  }
  if (!rows.length) {
    throw new Error(`${sourceLabel} returned no samples`);
  }
  return rows;
}

function parseScanData(lines, config) {
  const points = Math.max(0, Math.round(Number(config?.points) || 0));
  const rows = parseComplexSampleRows(lines, "Scan");
  if (points > 0 && rows.length !== points) {
    throw new Error(`Scan point mismatch: expected ${points}, received ${rows.length}`);
  }

  return {
    frequencies: linearSpace(config.startHz, config.stopHz, rows.length),
    samples: rows
  };
}

function parseDataTrace(lines, config) {
  const rows = parseComplexSampleRows(lines, "data 0");
  const points = Math.max(0, Math.round(Number(config?.points) || 0));
  if (points > 0 && rows.length !== points) {
    throw new Error(`data 0 point mismatch: expected ${points}, received ${rows.length}`);
  }

  const startHz = Number(config?.startHz);
  const stopHz = Number(config?.stopHz);
  const hasSweepRange = Number.isFinite(startHz) && Number.isFinite(stopHz);

  return {
    frequencies: hasSweepRange
      ? linearSpace(startHz, stopHz, rows.length)
      : linearSpace(0, Math.max(0, rows.length - 1), rows.length),
    samples: rows
  };
}

function parseCapabilities(lines) {
  const normalized = lines.join("\n").toLowerCase();
  const tokens = new Set(normalized.split(/[^a-z0-9_]+/).filter(Boolean));
  const has = (name) => tokens.has(name);
  return {
    sweep: has("sweep"),
    scan: has("scan"),
    scanBin: has("scan_bin"),
    data: has("data"),
    frequencies: has("frequencies"),
    capture: has("capture"),
    cal: has("cal"),
    save: has("save"),
    recall: has("recall"),
    trace: has("trace"),
    marker: has("marker"),
    edelay: has("edelay"),
    vbat: has("vbat"),
    pause: has("pause"),
    resume: has("resume")
  };
}

function parseCalibrationStatus(lines) {
  const statusText = lines.join(" ").trim();
  const normalized = statusText.toLowerCase();
  const completed = new Set();
  const hasEs = /\bes\b/.test(normalized);
  const hasEr = /\ber\b/.test(normalized);
  const hasEt = /\bet\b/.test(normalized);
  const applied = /cal['’]?ed/.test(normalized);

  if (/\bopen\b/.test(normalized)) {
    completed.add("open");
  }
  if (/\bshort\b/.test(normalized)) {
    completed.add("short");
  }
  if (/\bload\b/.test(normalized)) {
    completed.add("load");
  }
  if (/\bisoln\b/.test(normalized) || /\bisolation\b/.test(normalized)) {
    completed.add("isoln");
  }
  if (/\bthru\b/.test(normalized)) {
    completed.add("thru");
  }

  // Infer captured standards from solved terms:
  // Es implies OSL reflection standards were available.
  if (hasEs) {
    completed.add("open");
    completed.add("short");
    completed.add("load");
  }
  // Et implies thru step was available.
  if (hasEt) {
    completed.add("thru");
  }
  if (applied) {
    completed.add("done");
  }
  return {
    statusText,
    completedSteps: [...completed],
    terms: {
      Es: hasEs,
      Er: hasEr,
      Et: hasEt,
      applied
    }
  };
}

export class NanoVnaProtocol {
  constructor(transport, options = {}) {
    this.transport = transport;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
    this.pending = null;
    this.lastBinaryTransfer = null;
    this.lastCaptureDiagnostics = null;
    this.emitter = new Emitter();
    this.transport.onData((packet) => this.onPacket(packet));
  }

  onComm(handler) {
    return this.emitter.on("comm", handler);
  }

  onPacket(packet) {
    if (!packet || !this.pending) {
      return;
    }

    if (this.pending.mode === "binary") {
      this.pending.bytes.push(packet.bytes);
      this.pending.byteCount += packet.bytes?.length ?? 0;
      this.pending.chunkCount += 1;
      this.pending.tail = appendTailBytes(this.pending.tail, packet.bytes, 16);
      if (this.pending.stopOnPrompt) {
        const tail = this.pending.tail;
        if (BINARY_PROMPT_PATTERNS.some((pattern) => endsWithBytes(tail, pattern))) {
          const minPromptBytes = this.pending.promptMinBytes ?? 0;
          if (this.pending.byteCount >= minPromptBytes) {
            this.finalizePending(true, "prompt");
            return;
          }
          this.pending.sawPromptBeforeMin = true;
        }
      }
      // Avoid per-chunk timer churn during high-rate binary transfer.
      // For stopOnPrompt captures, we only need idle tracking once frame-size is reached
      // or after an early prompt hint indicates transfer ended short.
      const minBytes = this.pending.minBytes ?? 0;
      const shouldTrackIdle = !this.pending.stopOnPrompt
        || this.pending.sawPromptBeforeMin
        || this.pending.byteCount >= minBytes;
      if (shouldTrackIdle) {
        this.armIdleTimer();
      }
      return;
    }

    const text = packet.text ?? "";
    if (!text) {
      return;
    }
    this.emitter.emit("comm", { dir: "rx", mode: "text", text });

    this.pending.buffer += text;

    if (PROMPT_PATTERN.test(this.pending.buffer)) {
      this.finalizePending(true, "prompt");
      return;
    }

    if (this.pending.useIdleCompletion !== false) {
      this.armIdleTimer();
    }
  }

  armIdleTimer() {
    if (!this.pending) {
      return;
    }
    if (this.pending.idleTimer) {
      clearTimeout(this.pending.idleTimer);
    }
    const idleMs = Number.isFinite(this.pending.idleMs)
      ? Math.max(20, this.pending.idleMs)
      : this.idleMs;
    this.pending.idleTimer = setTimeout(() => {
      if (!this.pending) {
        return;
      }
      if (this.pending.mode === "binary" && this.pending.minBytes && this.pending.byteCount < this.pending.minBytes) {
        if (this.pending.sawPromptBeforeMin) {
          this.finalizePending(false, "short-frame");
        }
        return;
      }
      this.finalizePending(true, "idle");
    }, idleMs);
  }

  finalizePending(success, stopReason = success ? "complete" : "timeout") {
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
      if (pending.mode === "binary") {
        const elapsedMs = Date.now() - pending.startedAt;
        this.lastBinaryTransfer = {
          command: pending.command,
          chunks: pending.chunkCount,
          bytes: pending.byteCount,
          elapsedMs,
          timedOut: true,
          stopReason
        };
        this.emitter.emit("comm", {
          dir: "rx",
          mode: "binary",
          size: pending.byteCount,
          chunks: pending.chunkCount,
          elapsedMs,
          timedOut: true,
          stopReason
        });
        const reasonMessage = stopReason === "short-frame"
          ? `Command ended before minimum bytes: ${pending.command} (${pending.byteCount} bytes)`
          : `Command timed out: ${pending.command} (${pending.byteCount} bytes)`;
        pending.reject(new Error(reasonMessage));
        return;
      }
      pending.reject(new Error(`Command timed out: ${pending.command}`));
      return;
    }

    if (pending.mode === "binary") {
      const elapsedMs = Date.now() - pending.startedAt;
      this.lastBinaryTransfer = {
        command: pending.command,
        chunks: pending.chunkCount,
        bytes: pending.byteCount,
        elapsedMs,
        timedOut: false,
        stopReason
      };
      this.emitter.emit("comm", {
        dir: "rx",
        mode: "binary",
        size: pending.byteCount,
        chunks: pending.chunkCount,
        elapsedMs,
        timedOut: false,
        stopReason
      });
      pending.resolve(this.mergeBytes(pending.bytes));
      return;
    }

    pending.resolve(this.parseResponseLines(pending.buffer, pending.command));
  }

  parseResponseLines(raw, command) {
    return String(raw ?? "")
      .split(/\r\n|\n|\r/)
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

  trimConsoleEnvelopeRange(bytes, command) {
    let start = 0;
    let end = bytes.length;

    const headPatterns = [
      `${command}\r\n`,
      `\r\n${command}\r\n`,
      `${command}\n`,
      `\n${command}\n`,
      `ch> ${command}\r\n`,
      `ch> ${command}\n`,
      `\r\nch> ${command}\r\n`,
      `\nch> ${command}\n`
    ].map((s) => encodeAscii(s));
    for (const head of headPatterns) {
      if (startsWithBytes(bytes, head, start)) {
        start += head.length;
        break;
      }
    }

    const tailPatterns = [
      "\r\nch> ",
      "\nch> ",
      "ch> ",
      "\r\nch>",
      "\nch>",
      "ch>"
    ].map((s) => encodeAscii(s));
    for (const tail of tailPatterns) {
      if (endsWithBytes(bytes, tail, end)) {
        end -= tail.length;
        break;
      }
    }

    return {
      start,
      end,
      headBytes: start,
      tailBytes: bytes.length - end,
      bytes: bytes.slice(start, end)
    };
  }

  trimConsoleEnvelope(bytes, command) {
    return this.trimConsoleEnvelopeRange(bytes, command).bytes;
  }

  extractCaptureFrame(payload, frameBytes) {
    if (!payload || payload.length < frameBytes) {
      return null;
    }
    if (payload.length === frameBytes) {
      return { frame: payload, offset: 0, extraBytes: 0 };
    }

    const extraBytes = payload.length - frameBytes;
    const leftExtra = payload.slice(0, extraBytes);
    const rightExtra = payload.slice(frameBytes);
    const keepTailScore = asciiByteScore(leftExtra);
    const keepHeadScore = asciiByteScore(rightExtra);
    if (keepTailScore > keepHeadScore) {
      return {
        frame: payload.slice(extraBytes, extraBytes + frameBytes),
        offset: extraBytes,
        extraBytes
      };
    }
    return {
      frame: payload.slice(0, frameBytes),
      offset: 0,
      extraBytes
    };
  }

  async exec(command, options = {}) {
    if (this.pending) {
      throw new Error("Command already in flight");
    }

    const cfg = typeof options === "number"
      ? {
        timeoutMs: options,
        allowEmptyOnTimeout: false,
        idleMs: null,
        useIdleCompletion: false
      }
      : {
        timeoutMs: options.timeoutMs ?? this.timeoutMs,
        allowEmptyOnTimeout: options.allowEmptyOnTimeout ?? false,
        idleMs: Number.isFinite(options.idleMs) ? options.idleMs : null,
        useIdleCompletion: options.useIdleCompletion ?? false
      };

    return new Promise((resolve, reject) => {
      this.pending = {
        mode: "text",
        command,
        buffer: "",
        bytes: [],
        idleMs: cfg.idleMs,
        useIdleCompletion: cfg.useIdleCompletion,
        resolve,
        reject,
        idleTimer: null,
        timeoutTimer: setTimeout(() => {
          if (!this.pending) {
            return;
          }
          if (cfg.allowEmptyOnTimeout && !this.pending.buffer.trim()) {
            this.finalizePending(true, "allow-empty-timeout");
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
      this.emitter.emit("comm", { dir: "tx", mode: "text", text: `${command}\r` });
    });
  }

  async execBinary(command, options = {}) {
    if (this.pending) {
      throw new Error("Command already in flight");
    }

    const timeoutMs = options.timeoutMs ?? 10_000;
    const idleMs = options.idleMs ?? 300;
    const minBytes = options.minBytes ?? 0;
    const promptMinBytes = options.promptMinBytes ?? minBytes;
    const stopOnPrompt = options.stopOnPrompt ?? false;
    const prevIdle = this.idleMs;
    this.idleMs = idleMs;
    this.transport.setTextDecodingEnabled(false);
    if (typeof this.transport.setBinarySink === "function") {
      this.transport.setBinarySink(
        (bytes) => this.onPacket({ bytes, text: "" }),
        { flushMs: 12, flushBytes: 65536 }
      );
    }

    try {
      const rawBytes = await new Promise((resolve, reject) => {
        this.pending = {
          mode: "binary",
          command,
          buffer: "",
          bytes: [],
          byteCount: 0,
          chunkCount: 0,
          tail: new Uint8Array(0),
          stopOnPrompt,
          promptMinBytes,
          sawPromptBeforeMin: false,
          startedAt: Date.now(),
          minBytes,
          resolve,
          reject,
          idleTimer: null,
          timeoutTimer: setTimeout(() => {
            if (!this.pending) {
              return;
            }
            if (this.pending.mode === "binary" && this.pending.minBytes && this.pending.byteCount < this.pending.minBytes) {
              this.finalizePending(false, this.pending.sawPromptBeforeMin ? "short-frame" : "timeout");
              return;
            }
            this.finalizePending(true, "timeout");
          }, timeoutMs)
        };
        this.transport.writeLine(command).catch((error) => {
          if (this.pending) {
            clearTimeout(this.pending.timeoutTimer);
            this.pending = null;
          }
          reject(error);
        });
        this.emitter.emit("comm", { dir: "tx", mode: "text", text: `${command}\r` });
      });
      const envelope = this.trimConsoleEnvelopeRange(rawBytes, command);
      return {
        rawBytes,
        trimmedBytes: envelope.bytes,
        envelope,
        stats: this.lastBinaryTransfer ?? {
          command,
          chunks: 0,
          bytes: rawBytes.length,
          elapsedMs: 0
        }
      };
    } finally {
      this.idleMs = prevIdle;
      if (typeof this.transport.clearBinarySink === "function") {
        this.transport.clearBinarySink();
      }
      this.transport.setTextDecodingEnabled(true);
    }
  }

  async wake() {
    await this.transport.writeLine("");
  }

  async ensurePrompt(timeoutMs = 1_500) {
    try {
      await this.exec("", { allowEmptyOnTimeout: true, timeoutMs });
    } catch {
    }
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

  async getSweepConfigFromFrequencies() {
    const frequencies = await this.readFrequencies();
    if (!frequencies.length) {
      return null;
    }
    return {
      startHz: Math.round(frequencies[0]),
      stopHz: Math.round(frequencies[frequencies.length - 1]),
      points: frequencies.length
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
    // Legacy alias kept for compatibility with older callers.
    return this.scanTrace(config);
  }

  async scanTrace(config) {
    const points = Math.round(config.points);
    const start = Math.round(config.startHz);
    const stop = Math.round(config.stopHz);
    const lines = await this.exec(`scan ${start} ${stop} ${points} 2`);
    return parseScanData(lines, { startHz: start, stopHz: stop, points });
  }

  async readDataTrace(config = {}) {
    const lines = await this.exec("data 0", { timeoutMs: 8_000 });
    return parseDataTrace(lines, config);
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

  async getCalibrationStatus(options = {}) {
    const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : this.timeoutMs;
    const allowEmptyOnTimeout = options.allowEmptyOnTimeout ?? true;
    const lines = await this.exec("cal", {
      timeoutMs,
      allowEmptyOnTimeout
    });
    return parseCalibrationStatus(lines);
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

  async getElectricalDelay() {
    const lines = await this.exec("edelay");
    const joined = lines.join(" ");
    const numbers = joined.match(/-?\d+(?:\.\d+)?/g) ?? [];
    return parseNumber(numbers[0], 0);
  }

  async getBatteryVoltage() {
    const lines = await this.exec("vbat", { allowEmptyOnTimeout: true });
    const joined = lines.join(" ");
    const numbers = (joined.match(/-?\d+(?:\.\d+)?/g) ?? [])
      .map((token) => Number(token))
      .filter((value) => Number.isFinite(value));

    if (!numbers.length) {
      return { voltageV: null, rawLine: lines[0] ?? "" };
    }

    let voltageV = numbers[0];
    if (voltageV > 100) {
      voltageV /= 1000;
    }

    return {
      voltageV,
      rawLine: lines[0] ?? joined
    };
  }

  async setElectricalDelay(delayPs) {
    await this.exec(`edelay ${delayPs}`, { allowEmptyOnTimeout: true });
  }

  async pauseDevice() {
    await this.exec("pause", { allowEmptyOnTimeout: true, timeoutMs: 2_000 });
  }

  async resumeDevice() {
    await this.exec("resume", { allowEmptyOnTimeout: true, timeoutMs: 2_000 });
  }

  async captureScreenshot() {
    const FRAME_BYTES = 800 * 480 * 2;
    const CAPTURE_TIMEOUT_MS = 6_000;
    const CAPTURE_IDLE_MS = 220;
    const attempts = [];
    const maxAttempts = 3;
    await this.ensurePrompt(1_200);

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let transfer;
      try {
        transfer = await this.execBinary("capture", {
          timeoutMs: CAPTURE_TIMEOUT_MS,
          idleMs: CAPTURE_IDLE_MS,
          minBytes: 0,
          stopOnPrompt: false
        });
      } catch (error) {
        const stats = this.lastBinaryTransfer;
        attempts.push({
          attempt,
          rawBytes: stats?.bytes ?? 0,
          trimmedBytes: 0,
          envelopeHeadBytes: 0,
          envelopeTailBytes: 0,
          chunks: stats?.chunks ?? 0,
          elapsedMs: stats?.elapsedMs ?? 0,
          stopReason: stats?.stopReason ?? "timeout",
          frameBytes: 0,
          frameOffset: -1,
          payloadExtraBytes: 0,
          error: error.message
        });
        if (attempt < maxAttempts) {
          await this.ensurePrompt(1_200);
          await new Promise((resolve) => setTimeout(resolve, 250));
          continue;
        }
        const diagnostics = {
          success: false,
          frameTargetBytes: FRAME_BYTES,
          selectedAttempt: null,
          attempts
        };
        this.lastCaptureDiagnostics = diagnostics;
        throw error;
      }
      const frame = this.extractCaptureFrame(transfer.trimmedBytes, FRAME_BYTES);
      const attemptStats = {
        attempt,
        rawBytes: transfer.rawBytes.length,
        trimmedBytes: transfer.trimmedBytes.length,
        envelopeHeadBytes: transfer.envelope.headBytes,
        envelopeTailBytes: transfer.envelope.tailBytes,
        chunks: transfer.stats.chunks,
        elapsedMs: transfer.stats.elapsedMs,
        stopReason: transfer.stats.stopReason ?? "unknown",
        frameBytes: frame?.frame.length ?? 0,
        frameOffset: frame?.offset ?? -1,
        payloadExtraBytes: frame?.extraBytes ?? 0,
        error: null
      };
      attempts.push(attemptStats);

      if (frame) {
        const diagnostics = {
          success: true,
          frameTargetBytes: FRAME_BYTES,
          selectedAttempt: attempt,
          attempts
        };
        this.lastCaptureDiagnostics = diagnostics;
        return {
          blob: new Blob([frame.frame], { type: "application/octet-stream" }),
          diagnostics
        };
      }

      if (attempt < maxAttempts) {
        await this.ensurePrompt(1_200);
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }

    const diagnostics = {
      success: false,
      frameTargetBytes: FRAME_BYTES,
      selectedAttempt: null,
      attempts
    };
    this.lastCaptureDiagnostics = diagnostics;
    const last = attempts.at(-1);
    throw new Error(`Capture failed: incomplete frame (${last?.trimmedBytes ?? 0}/${FRAME_BYTES})`);
  }

  getLastCaptureDiagnostics() {
    return this.lastCaptureDiagnostics;
  }
}
