import { Emitter } from "../lib/emitter.js";

const DEFAULT_OPTIONS = {
  baudRate: 115200,
  dataBits: 8,
  stopBits: 1,
  parity: "none",
  flowControl: "none"
};

export class WebSerialTransport {
  constructor(options = {}) {
    this.emitter = new Emitter();
    this.port = null;
    this.reader = null;
    this.writer = null;
    this.readLoopActive = false;
    this.decoder = new TextDecoder();
    this.lineEnding = options.lineEnding ?? "\r";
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
        this.emitter.emit("data", {
          bytes: value,
          text: this.decoder.decode(value, { stream: true })
        });
      } catch (error) {
        this.emitter.emit("error", error);
        break;
      }
    }

    if (this.readLoopActive) {
      this.emitter.emit("disconnect");
    }
  }
}
