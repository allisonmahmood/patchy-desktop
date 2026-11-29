import { assert, describe, it } from "@effect/vitest";

import {
  PATCHY_DESKTOP_DEVICE_TOOL_INSTRUCTIONS,
  PATCHY_DESKTOP_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  PATCHY_DESKTOP_ORCHESTRATION_INSTRUCTIONS,
  patchyDesktopAcpPromptWithInstructions,
  patchyDesktopOrchestrationPrompt,
  patchyDesktopOrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("Patchy device instructions", () => {
  it("route device work through device_open and give Claude the line that loads the tools", () => {
    for (const intent of ["`device_list`", "`device_open`", "`agent-device`", "ssh", "`hostId`"]) {
      assert.include(PATCHY_DESKTOP_DEVICE_TOOL_INSTRUCTIONS, intent);
    }
    assert.notInclude(PATCHY_DESKTOP_DEVICE_TOOL_INSTRUCTIONS, "ToolSearch");
    const loadLine =
      " Load them with ToolSearch `select:mcp__patchy-desktop__device_list,mcp__patchy-desktop__device_open,mcp__patchy-desktop__device_screenshot,mcp__patchy-desktop__device_close`.";
    assert.include(PATCHY_DESKTOP_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH, loadLine);
    assert.equal(
      PATCHY_DESKTOP_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH.replace(loadLine, ""),
      PATCHY_DESKTOP_DEVICE_TOOL_INSTRUCTIONS,
    );
  });

  it("open the app before the returned command's snapshots, screenshots and input", () => {
    assert.include(
      PATCHY_DESKTOP_DEVICE_TOOL_INSTRUCTIONS,
      "its snapshots, screenshots and input need `open <app>` first,",
    );
  });

  it("keep the failure rule from taking over or closing a session another thread holds", () => {
    // agent-device's DEVICE_IN_USE advice is to rerun with the owner's --session or close it first.
    assert.include(
      PATCHY_DESKTOP_DEVICE_TOOL_INSTRUCTIONS,
      "follow its advice once, but never reuse or close another session unless the user explicitly asked; if it still fails,",
    );
  });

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
