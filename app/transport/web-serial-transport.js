import { Emitter } from "../lib/emitter.js";

const DEFAULT_OPTIONS = {
  baudRate: 115200,
  dataBits: 8,
  stopBits: 1,
  parity: "none",
  flowControl: "none",
  bufferSize: 1048576
};

function isRecoverableReadError(error) {
  const message = String(error?.message ?? error ?? "").toLowerCase();
  if (!message) {
    return false;
  }
  if (message.includes("break")) {
    return true;
  }
  if (message.includes("error 5") || message.includes("code 5")) {
    return true;
  }
  return false;
}

export class WebSerialTransport {
  constructor(options = {}) {
    this.emitter = new Emitter();
    this.port = null;
    this.reader = null;
    this.writer = null;
    this.readLoopActive = false;
    this.decoder = new TextDecoder();
    this.textDecodingEnabled = true;
    this.lineEnding = options.lineEnding ?? "\r";
    this.binarySink = null;
    this.binaryBatch = [];
    this.binaryBatchBytes = 0;
    this.binaryFlushTimer = null;
    this.binaryFlushMs = 12;
    this.binaryFlushBytes = 65536;
  }

  static supported() {
    return "serial" in navigator;
  }

  onData(handler) {
    return this.emitter.on("data", handler);
  }

  onError(handler) {
    return this.emitter.on("error", handler);
  }

  onDisconnect(handler) {
    return this.emitter.on("disconnect", handler);
  }

  async requestPort(filters = []) {
    this.port = await navigator.serial.requestPort({ filters });
    return this.port;
  }

  async open(options = {}) {
    if (!this.port) {
      await this.requestPort();
    }
    await this.port.open({ ...DEFAULT_OPTIONS, ...options });
    this.reader = this.port.readable.getReader();
    this.writer = this.port.writable.getWriter();
    this.readLoopActive = true;
    this.startReadLoop();
  }

  async close() {
    this.readLoopActive = false;
    this.clearBinarySink();
    await this.safeCancelReader();
    await this.safeReleaseWriter();
    if (this.port) {
      try {
        await this.port.close();
      } catch {
      }
    }
    this.port = null;
  }

  isOpen() {
    return Boolean(this.port?.readable && this.port?.writable);
  }

  setTextDecodingEnabled(enabled) {
    this.textDecodingEnabled = Boolean(enabled);
    // Reset decoder state when toggling modes so binary bytes do not contaminate text decode.
    this.decoder = new TextDecoder();
  }

  setBinarySink(handler, options = {}) {
    this.binarySink = typeof handler === "function" ? handler : null;
    this.binaryFlushMs = Number.isFinite(options.flushMs) ? Math.max(0, Math.round(options.flushMs)) : 12;
    this.binaryFlushBytes = Number.isFinite(options.flushBytes) ? Math.max(256, Math.round(options.flushBytes)) : 65536;
    this.flushBinaryBatch();
  }

  clearBinarySink() {
    this.flushBinaryBatch();
    this.binarySink = null;
  }

  enqueueBinaryChunk(chunk) {
    if (!this.binarySink || !chunk?.length) {
      return false;
    }
    const copy = chunk.slice();
    this.binaryBatch.push(copy);
    this.binaryBatchBytes += copy.length;
    if (this.binaryBatchBytes >= this.binaryFlushBytes) {
      this.flushBinaryBatch();
      return true;
    }
    if (!this.binaryFlushTimer) {
      this.binaryFlushTimer = setTimeout(() => this.flushBinaryBatch(), this.binaryFlushMs);
    }
    return true;
  }

  flushBinaryBatch() {
    if (this.binaryFlushTimer) {
      clearTimeout(this.binaryFlushTimer);
      this.binaryFlushTimer = null;
    }
    if (!this.binarySink) {
      this.binaryBatch = [];
      this.binaryBatchBytes = 0;
      return;
    }
    if (!this.binaryBatchBytes || !this.binaryBatch.length) {
      return;
    }
    const merged = new Uint8Array(this.binaryBatchBytes);
    let offset = 0;
    for (const part of this.binaryBatch) {
      merged.set(part, offset);
      offset += part.length;
    }
    this.binaryBatch = [];
    this.binaryBatchBytes = 0;
    this.binarySink(merged);
  }

  async writeRaw(bytes) {
    if (!this.writer) {
      throw new Error("Serial writer is not available");
    }
    await this.writer.write(bytes);
  }

  async writeLine(line) {
    const payload = new TextEncoder().encode(`${line.trim()}${this.lineEnding}`);
    await this.writeRaw(payload);
  }

  async safeCancelReader() {
    if (!this.reader) {
      return;
    }
    try {
      await this.reader.cancel();
    } catch {
    }
    try {
      this.reader.releaseLock();
    } catch {
    }
    this.reader = null;
  }

  async safeReleaseWriter() {
    if (!this.writer) {
      return;
    }
    try {
      this.writer.releaseLock();
    } catch {
    }
    this.writer = null;
  }

  async startReadLoop() {
    while (this.readLoopActive && this.reader) {
      try {
        const { value, done } = await this.reader.read();
        if (done) {
          break;
        }
        if (!value) {
          continue;
        }
        if (this.binarySink) {
          this.enqueueBinaryChunk(value);
          continue;
        }
        const text = this.textDecodingEnabled
          ? this.decoder.decode(value, { stream: true })
          : "";
        this.emitter.emit("data", {
          bytes: value,
          text
        });
      } catch (error) {
        if (isRecoverableReadError(error) && this.readLoopActive && this.reader) {
          await this.recoverReader();
          await new Promise((resolve) => setTimeout(resolve, 25));
          continue;
        }
        this.emitter.emit("error", error);
        break;
      }
    }

    if (this.readLoopActive) {
      this.emitter.emit("disconnect");
    }
  }

  async recoverReader() {
    if (!this.port?.readable) {
      return;
    }
    const prev = this.reader;
    this.reader = null;
    if (prev) {
      try {
        prev.releaseLock();
      } catch {
      }
    }
    try {
      this.reader = this.port.readable.getReader();
    } catch {
      this.reader = null;
    }
  }
}
