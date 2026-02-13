export function toLogMag(sample) {
  const mag = Math.hypot(sample.re, sample.im);
  return 20 * Math.log10(Math.max(mag, 1e-12));
}

export function toPhaseDeg(sample) {
  return (Math.atan2(sample.im, sample.re) * 180) / Math.PI;
}

export function toReflectionCoefficient(sample, scale = 1 / 32768) {
  return {
    re: sample.re * scale,
    im: sample.im * scale
  };
}

export function buildTraceSeries(traceFrame, format = "logmag") {
  if (!traceFrame?.frequencies?.length) {
    return [];
  }

  const series = [];
  for (let i = 0; i < traceFrame.frequencies.length; i += 1) {
    const sample = traceFrame.samples[i];
    if (!sample) {
      continue;
    }

    let y;
    if (format === "phase") {
      y = toPhaseDeg(sample);
    } else {
      y = toLogMag(sample);
    }

    series.push({
      x: traceFrame.frequencies[i],
      y,
      sample
    });
  }
  return series;
}
