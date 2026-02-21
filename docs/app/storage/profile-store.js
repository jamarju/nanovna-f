const KEY = "nanovna_web_profile_v1";

const DEFAULT_PROFILE = {
  sweep: {
    startHz: 1_000_000,
    stopHz: 900_000_000,
    points: 301
  },
  traceFormat: "logmag",
  slot: 0,
  edelayPs: 0,
  autoMarkers: true,
  themeMode: "system",
  chartSlots: ["smith", "swr"]
};

export function loadProfile() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) {
      return structuredClone(DEFAULT_PROFILE);
    }
    const parsed = JSON.parse(raw);
    return {
      ...structuredClone(DEFAULT_PROFILE),
      ...parsed,
      sweep: {
        ...DEFAULT_PROFILE.sweep,
        ...(parsed.sweep ?? {})
      }
    };
  } catch {
    return structuredClone(DEFAULT_PROFILE);
  }
}

export function saveProfile(profile) {
  localStorage.setItem(KEY, JSON.stringify(profile));
}

export function defaultProfile() {
  return structuredClone(DEFAULT_PROFILE);
}
