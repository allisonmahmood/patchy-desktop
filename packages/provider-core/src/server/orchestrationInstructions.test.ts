import { assert, describe, it } from "@effect/vitest";

import {
  PATCHY_DESKTOP_DEVICE_TOOL_INSTRUCTIONS,
  PATCHY_DESKTOP_ORCHESTRATION_INSTRUCTIONS,
  patchyDesktopAcpPromptWithInstructions,
  patchyDesktopOrchestrationPrompt,
  patchyDesktopOrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("Patchy device instructions", () => {
  it("reach OpenCode and Cursor only when the session holds device access", () => {
    assert.include(
      patchyDesktopOrchestrationSystemPrompt(true, true),
      PATCHY_DESKTOP_DEVICE_TOOL_INSTRUCTIONS,
    );
    assert.notInclude(patchyDesktopOrchestrationSystemPrompt(true, false), "## Patchy devices");
    assert.isUndefined(patchyDesktopOrchestrationSystemPrompt(false, true));

    const firstRun = (hasDeviceTools: boolean) =>
      patchyDesktopOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasPatchyDesktopMcp: true,
        hasDeviceTools,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      });
    assert.include(firstRun(true), PATCHY_DESKTOP_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## Patchy devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      patchyDesktopOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasPatchyDesktopMcp: true,
        hasDeviceTools: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
      });
    assert.include(laterRun(false), PATCHY_DESKTOP_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(laterRun(false), PATCHY_DESKTOP_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(laterRun(true), "Check the login screen.");

    // A provider's own guidance reaches a conversation that already had the rest.
    const providerRun = (providerInstructionsDelivered: boolean) =>
      patchyDesktopOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasPatchyDesktopMcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), PATCHY_DESKTOP_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasPatchyDesktopMcp: true,
      hasDeviceTools: false,
    } as const;
    const withDevices = patchyDesktopAcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    assert.include(withDevices, PATCHY_DESKTOP_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      patchyDesktopAcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(
      patchyDesktopAcpPromptWithInstructions({ prompt: "Hi.", state }),
      "## Patchy devices",
    );
    const withProxy = patchyDesktopAcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(
      patchyDesktopAcpPromptWithInstructions({ prompt: "Hi.", state }),
      "tool_call(",
    );
  });
});
