export const CALIBRATION_STEPS = ["open", "short", "load", "isoln", "thru", "done"];

export function nextCalibrationStep(completedSteps) {
  const done = new Set(completedSteps);
  return CALIBRATION_STEPS.find((step) => !done.has(step));
}

export function isCalibrationComplete(completedSteps) {
  const done = new Set(completedSteps);
  return CALIBRATION_STEPS.every((step) => done.has(step));
}
