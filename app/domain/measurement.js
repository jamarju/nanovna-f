export function toLogMag(sample) {
  const mag = Math.hypot(sample.re, sample.im);
  return 20 * Math.log10(Math.max(mag, 1e-12));
}

export function toPhaseDeg(sample) {
  return (Math.atan2(sample.im, sample.re) * 180) / Math.PI;
}

export function toReflectionCoefficient(sample, scale = 1) {
  return {
    re: sample.re * scale,
    im: sample.im * scale
  };
}

export function toSwr(sample) {
  const gamma = toReflectionCoefficient(sample);
  const mag = Math.hypot(gamma.re, gamma.im);
  const clamped = Math.min(0.9999, Math.max(0, mag));
  return (1 + clamped) / (1 - clamped);
}

export function toLinear(sample) {
  return Math.hypot(sample.re, sample.im);
}

export function toImpedance(sample, z0 = 50) {
  const g = toReflectionCoefficient(sample);
  const denRe = 1 - g.re;
  const denIm = -g.im;
  const den = denRe * denRe + denIm * denIm;
  if (den < 1e-12) {
    return { r: Number.POSITIVE_INFINITY, x: Number.POSITIVE_INFINITY };
  }
  const numRe = 1 + g.re;
  const numIm = g.im;
  const zr = ((numRe * denRe + numIm * denIm) / den) * z0;
  const zx = ((numIm * denRe - numRe * denIm) / den) * z0;
  return { r: zr, x: zx };
}

export function toImpedanceMagnitude(sample, z0 = 50) {
  const z = toImpedance(sample, z0);
  return Math.hypot(z.r, z.x);
}

export function toQFactor(sample, z0 = 50) {
  const z = toImpedance(sample, z0);
  if (!Number.isFinite(z.r) || Math.abs(z.r) < 1e-9) {
    return 0;
  }
  return Math.abs(z.x / z.r);
}

export function buildDelaySeries(traceFrame) {
  const frequencies = Array.isArray(traceFrame?.frequencies) ? traceFrame.frequencies : [];
  const samples = Array.isArray(traceFrame?.samples) ? traceFrame.samples : [];
  const count = Math.min(frequencies.length, samples.length);
  if (count < 2) {
    return [];
  }

  const phase = new Array(count);
  for (let i = 0; i < count; i += 1) {
    phase[i] = Math.atan2(samples[i].im, samples[i].re);
  }
  const unwrappedPhase = new Array(count);
  unwrappedPhase[0] = phase[0];
  for (let i = 1; i < count; i += 1) {
    let step = phase[i] - phase[i - 1];
    while (step > Math.PI) {
      step -= 2 * Math.PI;
    }
    while (step < -Math.PI) {
      step += 2 * Math.PI;
    }
    unwrappedPhase[i] = unwrappedPhase[i - 1] + step;
  }

  const out = [];
  for (let i = 0; i < count; i += 1) {
    const left = i === 0 ? 0 : i - 1;
    const right = i === count - 1 ? count - 1 : i + 1;
    const f0 = frequencies[left];
    const f1 = frequencies[right];
    if (!Number.isFinite(f0) || !Number.isFinite(f1) || f1 === f0) {
      continue;
    }
    const dphi = unwrappedPhase[right] - unwrappedPhase[left];
    const tau = -dphi / (2 * Math.PI * (f1 - f0)); // seconds
    out.push({
      x: frequencies[i],
      y: tau * 1e9, // ns
      sample: samples[i]
    });
  }
  return out;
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
    } else if (format === "swr") {
      y = Math.min(99, toSwr(sample));
    } else if (format === "linear") {
      y = toLinear(sample);
    } else if (format === "real") {
      y = sample.re;
    } else if (format === "imag") {
      y = sample.im;
    } else if (format === "resistance") {
      y = toImpedance(sample).r;
    } else if (format === "reactance") {
      y = toImpedance(sample).x;
    } else if (format === "q") {
      y = toQFactor(sample);
    } else if (format === "izi") {
      y = toImpedanceMagnitude(sample);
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
