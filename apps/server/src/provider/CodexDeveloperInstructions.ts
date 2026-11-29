import type { AgentFeedbackMode } from "@patchy-desktop/contracts";
import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import { buildRuntimeInstructions } from "@patchy-desktop/provider-core/server/runtimeInstructions";

import {
  PATCHY_DESKTOP_BROWSER_TOOL_INSTRUCTIONS,
  PATCHY_DESKTOP_DEVICE_TOOL_INSTRUCTIONS,
  patchyDesktopOrchestrationSections,
} from "@patchy-desktop/provider-core/server/orchestrationInstructions";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

export interface PatchyDesktopToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
  readonly nativeSubagents?: boolean;
}

const normalizeAvailability = (
  availability: boolean | PatchyDesktopToolAvailability,
): PatchyDesktopToolAvailability =>
  typeof availability === "boolean" ? { browser: availability, device: false } : availability;

/** Instructions for unavailable tools would steer the model away from its remaining automation. */
const toolInstructions = (tools: PatchyDesktopToolAvailability): string =>
  [
    tools.browser ? PATCHY_DESKTOP_BROWSER_TOOL_INSTRUCTIONS : "",
    tools.device ? PATCHY_DESKTOP_DEVICE_TOOL_INSTRUCTIONS : "",
  ]
    .filter(Boolean)
    .join("\n\n");

export interface CodexRuntimeInfo {
  readonly agentFeedback?: AgentFeedbackMode;
  /** Patchy: the working folder, for the Patchy instructions. */
  readonly cwd?: string | null;
  readonly patchy?: boolean | undefined; // Patchy: false while Patchy is off for the session
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | PatchyDesktopToolAvailability = true,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const availability = normalizeAvailability(toolsAvailable);
  const tools = toolInstructions(availability);
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      patchyDesktopOrchestrationSections(availability.nativeSubagents).map((section, index) => [
        `patchy_desktop_orchestration_${String(index + 1).padStart(2, "0")}`,
        { kind: "application" as const, value: section },
      ]),
    ),
    patchy_desktop_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({ harness: "Codex", ...runtime }),
    },
    ...(tools ? { patchy_desktop_tools: { kind: "application", value: tools } } : {}),
  };
}
