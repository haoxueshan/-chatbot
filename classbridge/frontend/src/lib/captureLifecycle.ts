import type { CaptureHealth } from "./captureHealth";

export type CaptureLifecycle = "IDLE" | "PREPARING" | "RECORDING" | "FLUSHING" |
  "AUDIO_DRAINING" | "ASR_FINISHING" | "FINALIZING" | "STOPPED" | "FAILED";

// Compatibility projection: lifecycle is independent of pressure and translation.
// No timers, transport calls or side effects; existing hook flags retain ownership.
export function captureLifecycle(flags: { active: boolean; preparing: boolean; flushing: boolean;
  settling: boolean; elapsed: number }, health?: CaptureHealth): CaptureLifecycle {
  if (flags.flushing) return "FLUSHING";
  if (flags.settling) {
    if (health?.finalization_phase === "AUDIO_DRAIN") return "AUDIO_DRAINING";
    if (health?.finalization_phase === "PROVIDER_FINISH") return "ASR_FINISHING";
    return "FINALIZING";
  }
  if (flags.active) return flags.preparing ? "PREPARING" : "RECORDING";
  if (health?.first_failure_code) return "FAILED";
  return flags.elapsed > 0 || health?.capture_state === "STOPPED" ? "STOPPED" : "IDLE";
}

export function finalizationLabel(health?: CaptureHealth): string {
  const phase = health?.finalization_phase;
  return phase && ["AUDIO_DRAIN","PROVIDER_FINISH","SOURCE_COMMIT","TRANSLATION_HANDOFF",
    "ARCHIVE_COMMIT","CLEANUP","DONE"].includes(phase) ? phase : "PENDING";
}
