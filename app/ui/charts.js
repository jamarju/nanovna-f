import {
  buildDelaySeries,
  buildTraceSeries,
  toImpedance,
  toReflectionCoefficient
} from "../domain/measurement.js";
import { clamp, formatHz } from "../lib/format.js";

const CARTESIAN_META = {
  swr: { label: "SWR", unit: "", min: 1, max: 10 },
  logmag: { label: "LOGMAG", unit: "dB", min: -80, max: 20 },
  phase: { label: "PHASE", unit: "deg", min: -180, max: 180 },
  delay: { label: "DELAY", unit: "ns" },
  linear: { label: "LINEAR", unit: "" },
  real: { label: "REAL", unit: "" },
  imag: { label: "IMAG", unit: "" },
  resistance: { label: "R", unit: "ohm" },
  reactance: { label: "X", unit: "ohm" },
  q: { label: "Q", unit: "" },
  izi: { label: "IZI", unit: "ohm" }
};

const CHART_PALETTE = {
  dark: {
    bg: "#06121c",
    gridMinor: "rgba(122, 199, 255, 0.05)",
    gridMajor: "rgba(122, 199, 255, 0.18)",
    gridFrame: "rgba(122, 199, 255, 0.28)",
    axis: "#8eb2ca",
    axisTitle: "#9dd2f3",
    trace: "#4dd0ff",
    traceComplex: "#55f1a8",
    markerText: "#ffdca2",
    markerBadgeBg: "rgba(5, 18, 28, 0.9)",
    hover: "#8bffbf",
    hoverOutline: "#0f4f36"
  },
  light: {
    bg: "#f7fbff",
    gridMinor: "rgba(40, 97, 128, 0.08)",
    gridMajor: "rgba(40, 97, 128, 0.2)",
    gridFrame: "rgba(40, 97, 128, 0.3)",
    axis: "#3f5f73",
    axisTitle: "#2a5f7e",
    trace: "#0d83b8",
    traceComplex: "#1f9a69",
    markerText: "#6f4913",
    markerBadgeBg: "rgba(255, 255, 255, 0.88)",
    hover: "#39c97f",
    hoverOutline: "#146f4b"
  }
};

function resolvePalette(theme = "dark") {
  return CHART_PALETTE[theme] ?? CHART_PALETTE.dark;
}

function clearCanvas(ctx, width, height, palette) {
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, width, height);
}

function getPlot(canvas) {
  const margin = {
    left: 100,
    right: 78,
    top: 58,
    bottom: 86
  };
  return {
    x: margin.left,
    y: margin.top,
    w: canvas.width - margin.left - margin.right,
    h: canvas.height - margin.top - margin.bottom
  };
}

export function traceIndexFromCanvasX(canvas, pointCount, canvasX) {
  if (!pointCount || pointCount < 2) {
    return 0;
  }
  const plot = getPlot(canvas);
  const ratio = clamp((canvasX - plot.x) / plot.w, 0, 1);
  return Math.round(ratio * (pointCount - 1));
}

function drawGrid(ctx, plot, palette, xMajor = 10, yMajor = 8, sub = 10) {
  ctx.lineWidth = 1;
  ctx.strokeStyle = palette.gridMinor;
  for (let i = 1; i < xMajor * sub; i += 1) {
    const x = plot.x + (i * plot.w) / (xMajor * sub);
    ctx.beginPath();
    ctx.moveTo(x, plot.y);
    ctx.lineTo(x, plot.y + plot.h);
    ctx.stroke();
  }
  for (let i = 1; i < yMajor * sub; i += 1) {
    const y = plot.y + (i * plot.h) / (yMajor * sub);
    ctx.beginPath();
    ctx.moveTo(plot.x, y);
    ctx.lineTo(plot.x + plot.w, y);
    ctx.stroke();
  }

  ctx.strokeStyle = palette.gridMajor;
  for (let i = 1; i < xMajor; i += 1) {
    const x = plot.x + (i * plot.w) / xMajor;
    ctx.beginPath();
    ctx.moveTo(x, plot.y);
    ctx.lineTo(x, plot.y + plot.h);
    ctx.stroke();
  }
  for (let i = 1; i < yMajor; i += 1) {
    const y = plot.y + (i * plot.h) / yMajor;
    ctx.beginPath();
    ctx.moveTo(plot.x, y);
    ctx.lineTo(plot.x + plot.w, y);
    ctx.stroke();
  }

  ctx.strokeStyle = palette.gridFrame;
  ctx.strokeRect(plot.x, plot.y, plot.w, plot.h);
}

function autoRange(values, fallbackMin = -1, fallbackMax = 1) {
  if (!values.length) {
    return { min: fallbackMin, max: fallbackMax };
  }
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const v of values) {
    if (!Number.isFinite(v)) {
      continue;
    }
    if (v < min) {
      min = v;
    }
    if (v > max) {
      max = v;
    }
  }
  if (!Number.isFinite(min) || !Number.isFinite(max) || min === max) {
    return { min: fallbackMin, max: fallbackMax };
  }
  const pad = (max - min) * 0.12;
  return { min: min - pad, max: max + pad };
}

function resolveSeries(traceFrame, type) {
  if (type === "delay") {
    return buildDelaySeries(traceFrame);
  }
  return buildTraceSeries(traceFrame, type);
}

function markerBadge(marker) {
  if (marker?.badge) {
    return String(marker.badge);
  }
  const label = String(marker?.label ?? "").trim();
  const manual = /^M?(\d+)$/i.exec(label);
  if (manual) {
    return manual[1];
  }
  return "";
}

function drawMarkerBadge(ctx, x, y, marker, bounds, palette) {
  const badge = markerBadge(marker);
  if (!badge) {
    return;
  }
  ctx.save();
  ctx.font = "bold 15px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const padX = 6;
  const width = Math.max(18, ctx.measureText(badge).width + padX * 2);
  const height = 18;
  const bx = clamp(x + 7, bounds.x + 2, bounds.x + bounds.w - width - 2);
  const by = clamp(y - 9, bounds.y + 2, bounds.y + bounds.h - height - 2);
  ctx.fillStyle = palette.markerBadgeBg;
  ctx.fillRect(bx, by, width, height);
  ctx.strokeStyle = marker.color ?? "#ffd166";
  ctx.strokeRect(bx, by, width, height);
  ctx.fillStyle = marker.color ?? "#ffd166";
  ctx.fillText(badge, bx + width / 2, by + height / 2 + 1);
  ctx.restore();
}

function drawAxes(ctx, plot, type, range, freqStart, freqStop, palette) {
  const meta = CARTESIAN_META[type] ?? CARTESIAN_META.logmag;
  const yMajor = 8;
  const xMajor = 10;

  ctx.fillStyle = palette.axis;
  ctx.font = "18px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.textAlign = "right";

  for (let i = 0; i <= yMajor; i += 1) {
    const y = plot.y + (i * plot.h) / yMajor;
    const value = range.max - (i / yMajor) * (range.max - range.min);
    const label = Math.abs(value) < 10 ? value.toFixed(2) : value.toFixed(1);
    const suffix = meta.unit ? ` ${meta.unit}` : "";
    ctx.fillText(`${label}${suffix}`, plot.x - 12, y + 4);
  }

  ctx.textBaseline = "alphabetic";
  for (let i = 0; i <= xMajor; i += 1) {
    if (i % 2 !== 0 && i !== xMajor) {
      continue;
    }
    const x = plot.x + (i * plot.w) / xMajor;
    const hz = freqStart + (i / xMajor) * (freqStop - freqStart);
    const label = formatHz(hz);
    if (i === 0) {
      ctx.textAlign = "left";
      ctx.fillText(label, plot.x + 2, plot.y + plot.h + 28);
      continue;
    }
    if (i === xMajor) {
      ctx.textAlign = "right";
      ctx.fillText(label, plot.x + plot.w - 2, plot.y + plot.h + 28);
      continue;
    }
    ctx.textAlign = "center";
    ctx.fillText(label, x, plot.y + plot.h + 28);
  }

  ctx.fillStyle = palette.axisTitle;
  ctx.textAlign = "left";
  ctx.fillText(meta.label, plot.x + 6, plot.y - 16);
}

function drawHoverPoint(ctx, x, y, palette) {
  ctx.beginPath();
  ctx.arc(x, y, 5, 0, Math.PI * 2);
  ctx.fillStyle = palette.hover;
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = palette.hoverOutline;
  ctx.stroke();
}

function formatScaledUnit(value, units) {
  const abs = Math.abs(value);
  for (const unit of units) {
    if (abs < unit.max) {
      return `${(value * unit.scale).toFixed(2)} ${unit.name}`;
    }
  }
  const fallback = units[units.length - 1];
  return `${(value * fallback.scale).toFixed(2)} ${fallback.name}`;
}

function formatReactiveAtFrequency(reactanceOhm, frequencyHz) {
  if (!Number.isFinite(reactanceOhm)) {
    return "X inf ohm";
  }
  if (!Number.isFinite(frequencyHz) || frequencyHz <= 0 || Math.abs(reactanceOhm) < 1e-9) {
    return `X ${reactanceOhm.toFixed(2)} ohm`;
  }
  if (reactanceOhm < 0) {
    const cFarads = 1 / (2 * Math.PI * frequencyHz * Math.abs(reactanceOhm));
    return `X ${reactanceOhm.toFixed(2)} ohm | C ${formatScaledUnit(cFarads, [
      { max: 1e-12, scale: 1e15, name: "fF" },
      { max: 1e-9, scale: 1e12, name: "pF" },
      { max: 1e-6, scale: 1e9, name: "nF" },
      { max: 1e-3, scale: 1e6, name: "uF" },
      { max: 1, scale: 1e3, name: "mF" },
      { max: Number.POSITIVE_INFINITY, scale: 1, name: "F" }
    ])}`;
  }
  const lHenries = reactanceOhm / (2 * Math.PI * frequencyHz);
  return `X ${reactanceOhm.toFixed(2)} ohm | L ${formatScaledUnit(lHenries, [
    { max: 1e-9, scale: 1e12, name: "pH" },
    { max: 1e-6, scale: 1e9, name: "nH" },
    { max: 1e-3, scale: 1e6, name: "uH" },
    { max: 1, scale: 1e3, name: "mH" },
    { max: Number.POSITIVE_INFINITY, scale: 1, name: "H" }
  ])}`;
}

function formatSmithImpedance(sample, frequencyHz) {
  const z = toImpedance(sample);
  if (!Number.isFinite(z.r) || !Number.isFinite(z.x)) {
    return "R inf ohm | X inf ohm";
  }
  return `R ${z.r.toFixed(2)} ohm | ${formatReactiveAtFrequency(z.x, frequencyHz)}`;
}

function renderCartesian(canvas, traceFrame, type, markers = [], hoverIndex = null, theme = "dark") {
  const ctx = canvas.getContext("2d");
  const palette = resolvePalette(theme);
  clearCanvas(ctx, canvas.width, canvas.height, palette);
  const plot = getPlot(canvas);
  drawGrid(ctx, plot, palette);

  const series = resolveSeries(traceFrame, type);
  const freqStart = traceFrame?.frequencies?.[0] ?? 0;
  const freqStop = traceFrame?.frequencies?.[traceFrame.frequencies.length - 1] ?? 0;
  const meta = CARTESIAN_META[type] ?? CARTESIAN_META.logmag;
  const computedRange = autoRange(series.map((p) => p.y));
  const range = {
    min: meta.min ?? computedRange.min,
    max: meta.max ?? computedRange.max
  };
  drawAxes(ctx, plot, type, range, freqStart, freqStop, palette);

  if (series.length < 2) {
    return;
  }

  ctx.strokeStyle = palette.trace;
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  for (let i = 0; i < series.length; i += 1) {
    const p = series[i];
    const x = plot.x + (i / (series.length - 1)) * plot.w;
    const y = plot.y + (1 - (p.y - range.min) / (range.max - range.min)) * plot.h;
    if (i === 0) {
      ctx.moveTo(x, y);
    } else {
      ctx.lineTo(x, y);
    }
  }
  ctx.stroke();

  let labelY = plot.y + 48;
  markers.forEach((marker) => {
    const i = marker.index;
    if (i < 0 || i >= series.length) {
      return;
    }
    const p = series[i];
    const x = plot.x + (i / (series.length - 1)) * plot.w;
    const y = plot.y + (1 - (p.y - range.min) / (range.max - range.min)) * plot.h;

    ctx.fillStyle = marker.color ?? "#ffd166";
    ctx.beginPath();
    ctx.arc(x, y, 4, 0, Math.PI * 2);
    ctx.fill();
    drawMarkerBadge(ctx, x, y, marker, plot, palette);

    const suffix = meta.unit ? ` ${meta.unit}` : "";
    ctx.fillStyle = palette.markerText;
    ctx.font = "18px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillText(`${marker.label} ${p.y.toFixed(2)}${suffix} @ ${formatHz(p.x)}`, plot.x + 8, labelY);
    labelY += 24;
  });

  if (Number.isInteger(hoverIndex) && hoverIndex >= 0 && hoverIndex < series.length) {
    const p = series[hoverIndex];
    const x = plot.x + (hoverIndex / (series.length - 1)) * plot.w;
    const y = plot.y + (1 - (p.y - range.min) / (range.max - range.min)) * plot.h;
    drawHoverPoint(ctx, x, y, palette);
  }
}

function drawSmithLikeGrid(ctx, cx, cy, radius, palette, polar = false) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.clip();

  ctx.strokeStyle = palette.gridMajor;
  ctx.lineWidth = 1;

  if (polar) {
    for (const rr of [0.2, 0.4, 0.6, 0.8]) {
      ctx.beginPath();
      ctx.arc(cx, cy, radius * rr, 0, Math.PI * 2);
      ctx.stroke();
    }
    for (let a = 0; a < 360; a += 30) {
      const rad = (a * Math.PI) / 180;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.cos(rad) * radius, cy + Math.sin(rad) * radius);
      ctx.stroke();
    }
  } else {
    for (const r of [0, 0.2, 0.5, 1, 2, 5]) {
      const centerX = cx + (radius * r) / (1 + r);
      const rad = radius / (1 + r);
      ctx.beginPath();
      ctx.arc(centerX, cy, rad, 0, Math.PI * 2);
      ctx.stroke();
    }

    for (const x of [0.2, 0.5, 1, 2, 5]) {
      const rad = radius / x;
      ctx.beginPath();
      ctx.arc(cx + radius, cy - radius / x, rad, 0, Math.PI, false);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx + radius, cy + radius / x, rad, Math.PI, 0, false);
      ctx.stroke();
    }
  }

  ctx.restore();

  ctx.strokeStyle = palette.gridFrame;
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(cx - radius, cy);
  ctx.lineTo(cx + radius, cy);
  ctx.stroke();
}

function renderComplexPlane(canvas, traceFrame, markers = [], polar = false, hoverIndex = null, theme = "dark") {
  const ctx = canvas.getContext("2d");
  const palette = resolvePalette(theme);
  clearCanvas(ctx, canvas.width, canvas.height, palette);

  const radius = Math.min(canvas.width, canvas.height) * 0.4;
  const cx = canvas.width / 2;
  const cy = canvas.height / 2;
  drawSmithLikeGrid(ctx, cx, cy, radius, palette, polar);

  if (!traceFrame?.samples?.length) {
    return;
  }

  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.clip();

  ctx.strokeStyle = palette.traceComplex;
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  traceFrame.samples.forEach((sample, index) => {
    const g = toReflectionCoefficient(sample);
    const px = cx + clamp(g.re, -1, 1) * radius;
    const py = cy - clamp(g.im, -1, 1) * radius;
    if (index === 0) {
      ctx.moveTo(px, py);
    } else {
      ctx.lineTo(px, py);
    }
  });
  ctx.stroke();
  ctx.restore();

  let textY = 42;
  markers.forEach((marker) => {
    const i = marker.index;
    if (i < 0 || i >= traceFrame.samples.length) {
      return;
    }
    const g = toReflectionCoefficient(traceFrame.samples[i]);
    const px = cx + clamp(g.re, -1, 1) * radius;
    const py = cy - clamp(g.im, -1, 1) * radius;
    ctx.fillStyle = marker.color ?? "#ffd166";
    ctx.beginPath();
    ctx.arc(px, py, 4, 0, Math.PI * 2);
    ctx.fill();
    drawMarkerBadge(ctx, px, py, marker, { x: 0, y: 0, w: canvas.width, h: canvas.height }, palette);
    ctx.fillStyle = palette.markerText;
    ctx.font = "18px ui-monospace, SFMono-Regular, Menlo, monospace";
    const freq = traceFrame.frequencies?.[i] ?? 0;
    ctx.fillText(`${marker.label} ${formatSmithImpedance(traceFrame.samples[i], freq)}`, 8, textY);
    textY += 24;
  });

  if (Number.isInteger(hoverIndex) && hoverIndex >= 0 && hoverIndex < traceFrame.samples.length) {
    const g = toReflectionCoefficient(traceFrame.samples[hoverIndex]);
    const px = cx + clamp(g.re, -1, 1) * radius;
    const py = cy - clamp(g.im, -1, 1) * radius;
    drawHoverPoint(ctx, px, py, palette);
  }
}

export function renderChart(canvas, traceFrame, type, markers = [], hoverIndex = null, theme = "dark") {
  if (type === "smith") {
    renderComplexPlane(canvas, traceFrame, markers, false, hoverIndex, theme);
    return;
  }
  if (type === "polar") {
    renderComplexPlane(canvas, traceFrame, markers, true, hoverIndex, theme);
    return;
  }
  renderCartesian(canvas, traceFrame, type, markers, hoverIndex, theme);
}
