import type { ProviderRuntimeModeLimit } from "@patchy-desktop/contracts/server";
import type { ClaudeBypassAvailability } from "../orchestration-v2/Adapters/ClaudeModeAvailability.ts";

/** Match the adapter: bypass is unavailable if Claude's settings couldn't be read. */
export function claudeModeLimits(
  availability?: ClaudeBypassAvailability,
): ProviderRuntimeModeLimit[] {
  const limits: ProviderRuntimeModeLimit[] = [];
  if (!availability || availability.bypassDisabled) {
    limits.push({ mode: "full-access", reason: "settings" });
  }
  if (availability?.autoDisabled) {
    limits.push({ mode: "auto", reason: availability.autoDisabledBy ?? "settings" });
  }
  return limits;
}
