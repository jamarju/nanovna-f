import { buildTraceSeries, toReflectionCoefficient } from "../domain/measurement.js";
import { formatHz, clamp } from "../lib/format.js";

const TRACE_RANGES = {
  logmag: { min: -80, max: 20, unit: "dB" },
  phase: { min: -180, max: 180, unit: "deg" }
};

function clearCanvas(ctx, width, height) {
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = "#06121c";
  ctx.fillRect(0, 0, width, height);
}

function drawTraceGrid(ctx, plot, xMajor = 10, yMajor = 8, sub = 10) {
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

  ctx.strokeStyle = "rgba(122, 199, 255, 0.16)";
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

  ctx.strokeStyle = "rgba(122, 199, 255, 0.25)";
  ctx.strokeRect(plot.x, plot.y, plot.w, plot.h);
}

function drawTraceAxes(ctx, plot, yRange, freqStart, freqStop, format) {
  const yMajor = 8;
  const xMajor = 10;

  ctx.fillStyle = "#8eb2ca";
  ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";

  for (let i = 0; i <= yMajor; i += 1) {
    const y = plot.y + (i * plot.h) / yMajor;
    const value = yRange.max - (i / yMajor) * (yRange.max - yRange.min);
    ctx.fillText(`${value.toFixed(0)} ${yRange.unit}`, 4, y + 4);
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
  ctx.fillText(`${format.toUpperCase()}  fixed scale`, plot.x + 6, plot.y + 14);
}

export function renderTrace(canvas, traceFrame, format = "logmag", markerIndex = null) {
  const ctx = canvas.getContext("2d");
  const width = canvas.width;
  const height = canvas.height;
  const plot = { x: 62, y: 20, w: width - 80, h: height - 56 };

  clearCanvas(ctx, width, height);
  drawTraceGrid(ctx, plot);

  const yRange = TRACE_RANGES[format] ?? TRACE_RANGES.logmag;
  const series = buildTraceSeries(traceFrame, format);
  const freqStart = traceFrame?.frequencies?.[0] ?? 0;
  const freqStop = traceFrame?.frequencies?.[traceFrame.frequencies.length - 1] ?? 0;
  drawTraceAxes(ctx, plot, yRange, freqStart, freqStop, format);

  if (series.length < 2) {
    return;
  }

  ctx.strokeStyle = "#4dd0ff";
  ctx.lineWidth = 1.8;
  ctx.beginPath();

  for (let i = 0; i < series.length; i += 1) {
    const p = series[i];
    const x = plot.x + (i / (series.length - 1)) * plot.w;
    const y = plot.y + (1 - (p.y - yRange.min) / (yRange.max - yRange.min)) * plot.h;
    if (i === 0) {
      ctx.moveTo(x, y);
    } else {
      ctx.lineTo(x, y);
    }
  }
  ctx.stroke();

  if (markerIndex != null && markerIndex >= 0 && markerIndex < series.length) {
    const p = series[markerIndex];
    const x = plot.x + (markerIndex / (series.length - 1)) * plot.w;
    const y = plot.y + (1 - (p.y - yRange.min) / (yRange.max - yRange.min)) * plot.h;
    ctx.fillStyle = "#ffd166";
    ctx.beginPath();
    ctx.arc(x, y, 4, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = "#ffdca2";
    ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillText(`M1 ${p.y.toFixed(2)} ${yRange.unit}`, plot.x + 180, plot.y + 14);
  }
}

function drawSmithGrid(ctx, cx, cy, radius) {
  ctx.strokeStyle = "rgba(122, 199, 255, 0.12)";
  ctx.lineWidth = 1;

  for (let i = 1; i <= 10; i += 1) {
    const rr = (radius * i) / 10;
    ctx.beginPath();
    ctx.arc(cx, cy, rr, 0, Math.PI * 2);
    ctx.stroke();
  }

  ctx.strokeStyle = "rgba(122, 199, 255, 0.2)";
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.stroke();

  for (const r of [0.2, 0.5, 1, 2, 5]) {
    const centerX = cx + (radius * r) / (1 + r);
    const rad = radius / (1 + r);
    ctx.beginPath();
    ctx.arc(centerX, cy, rad, 0, Math.PI * 2);
    ctx.stroke();
  }

  for (const x of [0.2, 0.5, 1, 2]) {
    const rad = radius / x;
    const centerY = cy + radius / x;
    ctx.beginPath();
    ctx.arc(cx + radius, centerY, rad, Math.PI, 0, false);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx + radius, cy - radius / x, rad, 0, Math.PI, false);
    ctx.stroke();
  }

  ctx.strokeStyle = "rgba(122, 199, 255, 0.35)";
  ctx.beginPath();
  ctx.moveTo(cx - radius, cy);
  ctx.lineTo(cx + radius, cy);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(cx, cy - radius);
  ctx.lineTo(cx, cy + radius);
  ctx.stroke();
}

export function renderSmith(canvas, traceFrame, markerIndex = null) {
  const ctx = canvas.getContext("2d");
  const width = canvas.width;
  const height = canvas.height;
  clearCanvas(ctx, width, height);

  const radius = Math.min(width, height) * 0.4;
  const cx = width / 2;
  const cy = height / 2;
  drawSmithGrid(ctx, cx, cy, radius);

  ctx.fillStyle = "#9dd2f3";
  ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.fillText("Re{Γ}", cx + radius - 42, cy - 6);
  ctx.fillText("Im{Γ}", cx + 6, cy - radius + 14);

  if (!traceFrame?.samples?.length) {
    return;
  }

  ctx.strokeStyle = "#55f1a8";
  ctx.lineWidth = 1.6;
  ctx.beginPath();

  traceFrame.samples.forEach((sample, index) => {
    const gamma = toReflectionCoefficient(sample);
    const px = cx + clamp(gamma.re, -1, 1) * radius;
    const py = cy - clamp(gamma.im, -1, 1) * radius;
    if (index === 0) {
      ctx.moveTo(px, py);
    } else {
      ctx.lineTo(px, py);
    }
  });

  ctx.stroke();

  if (markerIndex != null && markerIndex >= 0 && markerIndex < traceFrame.samples.length) {
    const gamma = toReflectionCoefficient(traceFrame.samples[markerIndex]);
    const px = cx + clamp(gamma.re, -1, 1) * radius;
    const py = cy - clamp(gamma.im, -1, 1) * radius;
    ctx.fillStyle = "#ffd166";
    ctx.beginPath();
    ctx.arc(px, py, 4, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = "#ffdca2";
    ctx.fillText(`M1 Γ=${gamma.re.toFixed(3)} ${gamma.im >= 0 ? "+" : ""}${gamma.im.toFixed(3)}j`, 8, 16);
  }
}
