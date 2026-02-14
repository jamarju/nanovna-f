import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NanoVnaProtocol } from "../app/protocol/nanovna-protocol.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");
const FRAME_BYTES = 800 * 480 * 2;

function encode(text) {
  return new TextEncoder().encode(text);
}

function joinBytes(chunks) {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function mulberry32(seed) {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let x = Math.imul(t ^ (t >>> 15), t | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

function randomInt(rand, min, max) {
  return Math.floor(rand() * (max - min + 1)) + min;
}

function splitIntoChunks(bytes, rand, minSize = 1, maxSize = 512) {
  const chunks = [];
  let offset = 0;
  while (offset < bytes.length) {
    const size = Math.min(randomInt(rand, minSize, maxSize), bytes.length - offset);
    chunks.push(bytes.slice(offset, offset + size));
    offset += size;
  }
  return chunks;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function splitAtOffsets(bytes, offsets = []) {
  const sorted = [...offsets]
    .map((v) => Math.max(0, Math.min(bytes.length, Number(v) || 0)))
    .sort((a, b) => a - b);
  const chunks = [];
  let start = 0;
  for (const end of sorted) {
    if (end > start) {
      chunks.push(bytes.slice(start, end));
      start = end;
    }
  }
  if (start < bytes.length) {
    chunks.push(bytes.slice(start));
  }
  return chunks;
}

function makeSyntheticFrame(seed = 0x1234) {
  const rand = mulberry32(seed);
  const out = new Uint8Array(FRAME_BYTES);
  for (let i = 0; i < out.length; i += 2) {
    const value = randomInt(rand, 0, 0xffff);
    out[i] = value & 0xff;
    out[i + 1] = (value >>> 8) & 0xff;
  }
  return out;
}

function makePayloadFromFrame(frame, prompt = "\r\nch> ", includeCommandEcho = true) {
  const head = includeCommandEcho ? encode("capture\r\n") : new Uint8Array(0);
  const tail = encode(prompt);
  return joinBytes([head, frame, tail]);
}

function loadReferenceRaw() {
  const file = path.join(ROOT, "captures", "capture-20260213-204125.raw.bin");
  if (!fs.existsSync(file)) {
    return null;
  }
  return new Uint8Array(fs.readFileSync(file));
}

class ReplayTransport {
  constructor(capturePlans) {
    this.capturePlans = capturePlans;
    this.captureIndex = 0;
    this.dataHandler = null;
    this.decoder = new TextDecoder();
    this.textDecodingEnabled = true;
    this.binarySink = null;
    this.binaryBatch = [];
    this.binaryBatchBytes = 0;
    this.binaryFlushTimer = null;
    this.binaryFlushMs = 8;
    this.binaryFlushBytes = 16384;
  }

  onData(handler) {
    this.dataHandler = handler;
  }

  setTextDecodingEnabled(enabled) {
    this.textDecodingEnabled = Boolean(enabled);
    this.decoder = new TextDecoder();
  }

  setBinarySink(handler, options = {}) {
    this.binarySink = typeof handler === "function" ? handler : null;
    this.binaryFlushMs = Number.isFinite(options.flushMs) ? Math.max(0, Math.round(options.flushMs)) : 8;
    this.binaryFlushBytes = Number.isFinite(options.flushBytes) ? Math.max(256, Math.round(options.flushBytes)) : 16384;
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

  async writeLine(line) {
    const cmd = String(line ?? "").trim();
    if (cmd === "capture") {
      const plan = this.capturePlans[this.captureIndex] ?? this.capturePlans.at(-1);
      this.captureIndex += 1;
      if (!plan) {
        throw new Error("No capture plan provided");
      }
      await this.emitPlannedPayload(plan);
      return;
    }
    await this.emitAscii("ch> ");
  }

  async emitPlannedPayload(plan) {
    if (plan.type === "none") {
      return;
    }
    const chunks = plan.chunks ?? [plan.payload];
    const chunkDelayMs = Number.isFinite(plan.chunkDelayMs) ? Math.max(0, plan.chunkDelayMs) : 0;
    for (let i = 0; i < chunks.length; i += 1) {
      this.emitData(chunks[i]);
      if (chunkDelayMs > 0) {
        await sleep(chunkDelayMs);
        continue;
      }
      if ((i % 32) === 0) {
        await Promise.resolve();
      }
    }
    this.flushBinaryBatch();
  }

  async emitAscii(text) {
    this.emitData(encode(text));
    await Promise.resolve();
  }

  emitData(bytes) {
    if (!this.dataHandler) {
      return;
    }
    if (this.binarySink) {
      this.enqueueBinaryChunk(bytes);
      return;
    }
    const text = this.textDecodingEnabled ? this.decoder.decode(bytes, { stream: true }) : "";
    this.dataHandler({ bytes, text });
  }
}

async function runScenario(name, capturePlans) {
  const transport = new ReplayTransport(capturePlans);
  const protocol = new NanoVnaProtocol(transport);
  try {
    const result = await protocol.captureScreenshot();
    const diagnostics = result.diagnostics;
    const attempts = diagnostics.attempts ?? [];
    console.log(`[PASS] ${name}`);
    console.log(`  selectedAttempt=${diagnostics.selectedAttempt} attempts=${attempts.length}`);
    for (const a of attempts) {
      console.log(`  #${a.attempt} raw=${a.rawBytes} trim=${a.trimmedBytes} frame=${a.frameBytes} chunks=${a.chunks} t=${a.elapsedMs}ms stop=${a.stopReason ?? "-"}`);
    }
    return { pass: true, diagnostics };
  } catch (error) {
    const diagnostics = protocol.getLastCaptureDiagnostics();
    console.log(`[FAIL] ${name}`);
    console.log(`  error=${error.message}`);
    if (diagnostics?.attempts?.length) {
      for (const a of diagnostics.attempts) {
        console.log(`  #${a.attempt} raw=${a.rawBytes} trim=${a.trimmedBytes} frame=${a.frameBytes} chunks=${a.chunks} t=${a.elapsedMs}ms stop=${a.stopReason ?? "-"} err=${a.error ?? "-"}`);
      }
    }
    return { pass: false, error, diagnostics };
  }
}

async function main() {
  const rand = mulberry32(0xdecafbad);
  const refRaw = loadReferenceRaw();
  const syntheticFrame = makeSyntheticFrame(0xbeef);
  const fullPayload = refRaw ?? makePayloadFromFrame(syntheticFrame, "\r\nch> ", true);

  const frameOnly = refRaw
    ? refRaw.slice(9, refRaw.length - 4)
    : syntheticFrame;

  const shortFrame = frameOnly.slice(0, frameOnly.length - 1800);
  const shortPayload = makePayloadFromFrame(shortFrame, "\r\nch> ", true);
  const fullPayloadNoSpacePrompt = makePayloadFromFrame(frameOnly, "ch>", true);
  const embeddedPromptOffset = 120_000;
  const embeddedPrompt = encode("ch> ");
  const embeddedPromptFrame = frameOnly.slice();
  embeddedPromptFrame.set(embeddedPrompt, embeddedPromptOffset);
  const embeddedPromptPayload = makePayloadFromFrame(embeddedPromptFrame, "\r\nch> ", true);
  const commandHeadBytes = encode("capture\r\n").length;
  const promptBoundaryOffset = commandHeadBytes + embeddedPromptOffset + embeddedPrompt.length;
  const embeddedChunks = splitAtOffsets(embeddedPromptPayload, [promptBoundaryOffset]);

  const scenarios = [
    {
      name: "reference/full capture with random chunking",
      plans: [
        { type: "bytes", payload: fullPayload, chunks: splitIntoChunks(fullPayload, rand, 1, 256) }
      ]
    },
    {
      name: "retry short then full",
      plans: [
        { type: "bytes", payload: shortPayload, chunks: splitIntoChunks(shortPayload, rand, 1, 192) },
        { type: "bytes", payload: fullPayload, chunks: splitIntoChunks(fullPayload, rand, 1, 320) }
      ]
    },
    {
      name: "prompt without trailing space",
      plans: [
        { type: "bytes", payload: fullPayloadNoSpacePrompt, chunks: splitIntoChunks(fullPayloadNoSpacePrompt, rand, 1, 220) }
      ]
    },
    {
      name: "paced stream near real transfer timing",
      plans: [
        {
          type: "bytes",
          payload: fullPayload,
          chunks: splitIntoChunks(fullPayload, rand, 3000, 6000),
          chunkDelayMs: 6
        }
      ]
    },
    {
      name: "embedded ch> inside frame should not truncate",
      plans: [
        { type: "bytes", payload: embeddedPromptPayload, chunks: embeddedChunks }
      ]
    },
    {
      name: "all attempts short should fail",
      plans: [
        { type: "bytes", payload: shortPayload, chunks: splitIntoChunks(shortPayload, rand, 1, 180) },
        { type: "bytes", payload: shortPayload, chunks: splitIntoChunks(shortPayload, rand, 1, 180) },
        { type: "bytes", payload: shortPayload, chunks: splitIntoChunks(shortPayload, rand, 1, 180) }
      ],
      expectFail: true
    }
  ];

  let passed = 0;
  let failed = 0;
  for (const scenario of scenarios) {
    const result = await runScenario(scenario.name, scenario.plans);
    const ok = scenario.expectFail ? !result.pass : result.pass;
    if (ok) {
      passed += 1;
    } else {
      failed += 1;
    }
  }

  // Stress: 25 runs of full capture with varied chunking.
  let stressFailures = 0;
  for (let i = 0; i < 25; i += 1) {
    const prompt = i % 2 === 0 ? "\r\nch> " : "ch>";
    const payload = refRaw ?? makePayloadFromFrame(frameOnly, prompt, true);
    const plans = [
      { type: "bytes", payload, chunks: splitIntoChunks(payload, rand, 1, 384) }
    ];
    const result = await runScenario(`stress-${i + 1}`, plans);
    if (!result.pass) {
      stressFailures += 1;
    }
  }

  console.log("");
  console.log(`Harness summary: scenarios pass=${passed} fail=${failed} | stress failures=${stressFailures}/25`);
  process.exitCode = failed > 0 || stressFailures > 0 ? 1 : 0;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
