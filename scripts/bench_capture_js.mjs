#!/usr/bin/env node

import { open as openFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import process from "node:process";
import { NanoVnaProtocol } from "../app/protocol/nanovna-protocol.js";

const execFileAsync = promisify(execFile);
const TEXT_ENCODER = new TextEncoder();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseArgs(argv) {
  const out = {
    port: "",
    runs: 5,
    pauseEach: false,
    settleMs: 250
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--port" && argv[i + 1]) {
      out.port = argv[i + 1];
      i += 1;
      continue;
    }
    if (token === "--runs" && argv[i + 1]) {
      const n = Number(argv[i + 1]);
      if (Number.isFinite(n) && n > 0) {
        out.runs = Math.round(n);
      }
      i += 1;
      continue;
    }
    if (token === "--pause-each") {
      out.pauseEach = true;
      continue;
    }
    if (token === "--settle-ms" && argv[i + 1]) {
      const n = Number(argv[i + 1]);
      if (Number.isFinite(n) && n >= 0) {
        out.settleMs = Math.round(n);
      }
      i += 1;
      continue;
    }
  }
  return out;
}

function percentile(values, p) {
  if (!values.length) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(0, Math.min(sorted.length - 1, Math.round((sorted.length - 1) * p)));
  return sorted[rank];
}

async function listPorts() {
  const { stdout } = await execFileAsync("sh", [
    "-lc",
    "ls /dev/cu.* 2>/dev/null | rg 'usbmodem|usbserial|wchusbserial|SLAB_USBtoUART' || true"
  ]);
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

class NodeSerialTransport {
  constructor(portPath) {
    this.portPath = portPath;
    this.fd = null;
    this.readLoopActive = false;
    this.decoder = new TextDecoder();
    this.textDecodingEnabled = true;
    this.lineEnding = "\r";
    this.dataHandler = null;
    this.errorHandler = null;
    this.disconnectHandler = null;
  }

  onData(handler) {
    this.dataHandler = handler;
  }

  onError(handler) {
    this.errorHandler = handler;
  }

  onDisconnect(handler) {
    this.disconnectHandler = handler;
  }

  setTextDecodingEnabled(enabled) {
    this.textDecodingEnabled = Boolean(enabled);
    this.decoder = new TextDecoder();
  }

  async open() {
    await execFileAsync("stty", [
      "-f",
      this.portPath,
      "115200",
      "cs8",
      "-cstopb",
      "-parenb",
      "-ixon",
      "-ixoff",
      "raw",
      "min",
      "0",
      "time",
      "1"
    ]);
    this.fd = await openFile(this.portPath, "r+");
    this.readLoopActive = true;
    this.startReadLoop();
  }

  async close() {
    this.readLoopActive = false;
    if (this.fd) {
      try {
        await this.fd.close();
      } catch {
      }
      this.fd = null;
    }
  }

  async writeLine(line) {
    if (!this.fd) {
      throw new Error("Serial writer is not available");
    }
    const payload = TEXT_ENCODER.encode(`${String(line ?? "").trim()}${this.lineEnding}`);
    await this.fd.write(payload, 0, payload.length, null);
  }

  async startReadLoop() {
    const buf = Buffer.allocUnsafe(65536);
    while (this.readLoopActive && this.fd) {
      try {
        const { bytesRead } = await this.fd.read(buf, 0, buf.length, null);
        if (!this.readLoopActive) {
          break;
        }
        if (!bytesRead) {
          await sleep(5);
          continue;
        }
        const chunk = new Uint8Array(buf.buffer, buf.byteOffset, bytesRead).slice();
        const text = this.textDecodingEnabled
          ? this.decoder.decode(chunk, { stream: true })
          : "";
        this.dataHandler?.({ bytes: chunk, text });
      } catch (error) {
        this.errorHandler?.(error);
        break;
      }
    }
    if (this.readLoopActive) {
      this.disconnectHandler?.();
    }
  }
}

async function main() {
  const { port: requestedPort, runs, pauseEach, settleMs } = parseArgs(process.argv.slice(2));
  const ports = await listPorts();
  const port = requestedPort || ports[0];
  if (!port) {
    throw new Error("No serial port found. Pass --port /dev/cu.usbmodemXXXX");
  }

  const transport = new NodeSerialTransport(port);
  const protocol = new NanoVnaProtocol(transport);
  transport.onError((error) => {
    console.error(`[transport-error] ${error?.message ?? error}`);
  });

  await transport.open();
  await protocol.wake();
  await protocol.ensurePrompt(1200);

  const elapsedMs = [];
  for (let i = 1; i <= runs; i += 1) {
    if (pauseEach) {
      await protocol.pauseDevice();
      if (settleMs > 0) {
        await sleep(settleMs);
      }
    }
    const start = performance.now();
    const result = await protocol.captureScreenshot();
    const elapsed = performance.now() - start;
    elapsedMs.push(elapsed);
    const selected = result?.diagnostics?.selectedAttempt ?? "-";
    const attempt = result?.diagnostics?.attempts?.find((a) => a.attempt === selected) ?? null;
    const rawBytes = attempt?.rawBytes ?? 0;
    const trimmed = attempt?.trimmedBytes ?? 0;
    const stop = attempt?.stopReason ?? "-";
    console.log(`run ${i}: ${elapsed.toFixed(1)} ms | attempt=${selected} raw=${rawBytes} trim=${trimmed} stop=${stop}`);
    if (pauseEach) {
      await protocol.resumeDevice();
    }
    await sleep(100);
  }

  // The outstanding read promise on a serial character device can stall close in Node.
  // Fire-and-forget close and terminate once summary is printed.
  transport.close().catch(() => {});

  const avg = elapsedMs.reduce((sum, v) => sum + v, 0) / elapsedMs.length;
  const p50 = percentile(elapsedMs, 0.5);
  const p95 = percentile(elapsedMs, 0.95);
  const min = Math.min(...elapsedMs);
  const max = Math.max(...elapsedMs);
  console.log("");
  console.log(`port=${port} runs=${runs} pauseEach=${pauseEach ? "yes" : "no"} settleMs=${settleMs}`);
  console.log(`avg=${avg.toFixed(1)} ms p50=${p50.toFixed(1)} ms p95=${p95.toFixed(1)} ms min=${min.toFixed(1)} ms max=${max.toFixed(1)} ms`);
  process.exit(0);
}

main().catch((error) => {
  console.error(error?.stack ?? error?.message ?? error);
  process.exitCode = 1;
});
