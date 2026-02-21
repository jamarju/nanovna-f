export function formatHz(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    return "-";
  }
  if (Math.abs(n) >= 1e9) {
    return `${(n / 1e9).toFixed(3)} GHz`;
  }
  if (Math.abs(n) >= 1e6) {
    return `${(n / 1e6).toFixed(3)} MHz`;
  }
  if (Math.abs(n) >= 1e3) {
    return `${(n / 1e3).toFixed(3)} kHz`;
  }
  return `${n.toFixed(0)} Hz`;
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function linearSpace(start, stop, points) {
  if (points <= 1) {
    return [start];
  }
  const step = (stop - start) / (points - 1);
  return Array.from({ length: points }, (_, i) => start + i * step);
}
