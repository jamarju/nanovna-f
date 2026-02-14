const KEY = "nanovna_antenna_records_v1";

function toFinite(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeSample(raw) {
  if (Array.isArray(raw) && raw.length >= 2) {
    const re = Number(raw[0]);
    const im = Number(raw[1]);
    if (Number.isFinite(re) && Number.isFinite(im)) {
      return { re, im };
    }
    return null;
  }
  if (raw && typeof raw === "object") {
    const re = Number(raw.re);
    const im = Number(raw.im);
    if (Number.isFinite(re) && Number.isFinite(im)) {
      return { re, im };
    }
  }
  return null;
}

function normalizeTraceFrame(raw) {
  if (!raw || typeof raw !== "object") {
    return null;
  }

  const samples = Array.isArray(raw.samples)
    ? raw.samples.map((sample) => normalizeSample(sample)).filter(Boolean)
    : [];

  const frequencies = Array.isArray(raw.frequencies)
    ? raw.frequencies.map((value) => Number(value)).filter((value) => Number.isFinite(value))
    : [];

  if (samples.length < 2 || frequencies.length !== samples.length) {
    return null;
  }

  return {
    frequencies,
    samples,
    timestamp: Math.round(toFinite(raw.timestamp, Date.now()))
  };
}

function normalizeSweep(raw, traceFrame) {
  const frequencies = traceFrame?.frequencies ?? [];
  const fallbackStart = frequencies[0] ?? 0;
  const fallbackStop = frequencies[frequencies.length - 1] ?? fallbackStart;
  const fallbackPoints = frequencies.length;

  return {
    startHz: Math.round(toFinite(raw?.startHz, fallbackStart)),
    stopHz: Math.round(toFinite(raw?.stopHz, fallbackStop)),
    points: Math.max(2, Math.round(toFinite(raw?.points, fallbackPoints)))
  };
}

function normalizeName(value, fallbackName) {
  const trimmed = String(value ?? "").trim();
  return trimmed || fallbackName;
}

export function createAntennaRecordId() {
  const stamp = Date.now().toString(36);
  if (globalThis.crypto?.getRandomValues) {
    const bytes = new Uint32Array(1);
    globalThis.crypto.getRandomValues(bytes);
    return `ant-${stamp}-${bytes[0].toString(36)}`;
  }
  return `ant-${stamp}-${Math.floor(Math.random() * 1_000_000).toString(36)}`;
}

export function coerceAntennaRecord(raw, options = {}) {
  const fallbackName = options.fallbackName ?? "Antenna";
  const idFactory = options.idFactory ?? createAntennaRecordId;
  if (!raw || typeof raw !== "object") {
    return null;
  }

  const traceFrame = normalizeTraceFrame(raw.traceFrame ?? raw);
  if (!traceFrame) {
    return null;
  }

  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : idFactory();
  const name = normalizeName(raw.name, fallbackName);
  const createdAt = typeof raw.createdAt === "string" && raw.createdAt
    ? raw.createdAt
    : new Date().toISOString();
  const sweep = normalizeSweep(raw.sweep, traceFrame);
  const display = {
    edelayPs: Math.round(toFinite(raw?.display?.edelayPs ?? raw?.edelayPs, 0))
  };

  return {
    id,
    name,
    createdAt,
    sweep,
    display,
    traceFrame
  };
}

export function loadAntennaRecords() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) {
      return [];
    }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .map((entry, index) => coerceAntennaRecord(entry, {
        fallbackName: `Antenna ${index + 1}`,
        idFactory: createAntennaRecordId
      }))
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function saveAntennaRecords(records) {
  localStorage.setItem(KEY, JSON.stringify(records));
}
