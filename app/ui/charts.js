import {
  buildDelaySeries,
  buildTraceSeries,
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

function clearCanvas(ctx, width, height) {
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = "#06121c";
  ctx.fillRect(0, 0, width, height);
}

function getPlot(canvas) {
  return { x: 62, y: 22, w: canvas.width - 80, h: canvas.height - 58 };
}

export function traceIndexFromCanvasX(canvas, pointCount, canvasX) {
  if (!pointCount || pointCount < 2) {
    return 0;
  }
  const plot = getPlot(canvas);
  const ratio = clamp((canvasX - plot.x) / plot.w, 0, 1);
  return Math.round(ratio * (pointCount - 1));
}

function drawGrid(ctx, plot, xMajor = 10, yMajor = 8, sub = 10) {
  ctx.lineWidth = 1;
  ctx.strokeStyle = "rgba(122, 199, 255, 0.05)";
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

  ctx.strokeStyle = "rgba(122, 199, 255, 0.18)";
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

  ctx.strokeStyle = "rgba(122, 199, 255, 0.28)";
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

function drawAxes(ctx, plot, type, range, freqStart, freqStop) {
  const meta = CARTESIAN_META[type] ?? CARTESIAN_META.logmag;
  const yMajor = 8;
  const xMajor = 10;

  ctx.fillStyle = "#8eb2ca";
  ctx.font = "20px ui-monospace, SFMono-Regular, Menlo, monospace";

  for (let i = 0; i <= yMajor; i += 1) {
    const y = plot.y + (i * plot.h) / yMajor;
    const value = range.max - (i / yMajor) * (range.max - range.min);
    const label = Math.abs(value) < 10 ? value.toFixed(2) : value.toFixed(1);
    const suffix = meta.unit ? ` ${meta.unit}` : "";
    ctx.fillText(`${label}${suffix}`, 4, y + 4);
  }

  for (let i = 0; i <= xMajor; i += 1) {
    if (i % 2 !== 0 && i !== xMajor) {
      continue;
    }
    const x = plot.x + (i * plot.w) / xMajor;
    const hz = freqStart + (i / xMajor) * (freqStop - freqStart);
    ctx.fillText(formatHz(hz), x - 24, plot.y + plot.h + 16);
  }

  ctx.fillStyle = "#9dd2f3";
  ctx.fillText(meta.label, plot.x + 6, plot.y + 14);
}

function renderCartesian(canvas, traceFrame, type, markers = []) {
  const ctx = canvas.getContext("2d");
  clearCanvas(ctx, canvas.width, canvas.height);
  const plot = getPlot(canvas);
  drawGrid(ctx, plot);

  const series = resolveSeries(traceFrame, type);
  const freqStart = traceFrame?.frequencies?.[0] ?? 0;
  const freqStop = traceFrame?.frequencies?.[traceFrame.frequencies.length - 1] ?? 0;
  const meta = CARTESIAN_META[type] ?? CARTESIAN_META.logmag;
  const computedRange = autoRange(series.map((p) => p.y));
  const range = {
    min: meta.min ?? computedRange.min,
    max: meta.max ?? computedRange.max
  };
  drawAxes(ctx, plot, type, range, freqStart, freqStop);

  if (series.length < 2) {
    return;
  }

  ctx.strokeStyle = "#4dd0ff";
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

  let labelY = plot.y + 30;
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

    const suffix = meta.unit ? ` ${meta.unit}` : "";
    ctx.fillStyle = "#ffdca2";
    ctx.font = "18px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillText(`${marker.label} ${p.y.toFixed(2)}${suffix} @ ${formatHz(p.x)}`, plot.x + 8, labelY);
    labelY += 12;
  });
}

function drawSmithLikeGrid(ctx, cx, cy, radius, polar = false) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.clip();

  ctx.strokeStyle = "rgba(122, 199, 255, 0.24)";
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

  ctx.strokeStyle = "rgba(122, 199, 255, 0.35)";
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(cx - radius, cy);
  ctx.lineTo(cx + radius, cy);
  ctx.stroke();
}

function renderComplexPlane(canvas, traceFrame, markers = [], polar = false) {
  const ctx = canvas.getContext("2d");
  clearCanvas(ctx, canvas.width, canvas.height);

  const radius = Math.min(canvas.width, canvas.height) * 0.4;
  const cx = canvas.width / 2;
  const cy = canvas.height / 2;
  drawSmithLikeGrid(ctx, cx, cy, radius, polar);

  if (!traceFrame?.samples?.length) {
    return;
  }

  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.clip();

  ctx.strokeStyle = "#55f1a8";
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

  let textY = 16;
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
    ctx.fillStyle = "#ffdca2";
    ctx.font = "18px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillText(`${marker.label} Γ=${g.re.toFixed(3)} ${g.im >= 0 ? "+" : ""}${g.im.toFixed(3)}j`, 8, textY);
    textY += 12;
  });
}

export function renderChart(canvas, traceFrame, type, markers = []) {
  if (type === "smith") {
    renderComplexPlane(canvas, traceFrame, markers, false);
    return;
  }
  if (type === "polar") {
    renderComplexPlane(canvas, traceFrame, markers, true);
    return;
  }
  renderCartesian(canvas, traceFrame, type, markers);
}
