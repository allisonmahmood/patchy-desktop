import { assert, describe, it } from "@effect/vitest";

import {
  stripPatchyDesktopPromptInstructions,
  PATCHY_DESKTOP_BROWSER_TOOL_INSTRUCTIONS,
  PATCHY_DESKTOP_DEVICE_TOOL_INSTRUCTIONS,
  PATCHY_DESKTOP_ORCHESTRATION_INSTRUCTIONS,
  patchyDesktopAcpPromptWithInstructions,
  patchyDesktopOrchestrationPrompt,
  patchyDesktopOrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";
import { buildRuntimeInstructions } from "./runtimeInstructions.ts";

describe("Patchy device instructions", () => {
  it.each([
    ["device", "## Patchy devices"],
    ["browser", "## Patchy browser"],
  ] as const)(
    "reach OpenCode and Cursor only when the session holds %s access",
    (tool, heading) => {
      const prompt = (input: {
        readonly granted: boolean;
        readonly orchestrationDelivered: boolean;
        readonly delivered: boolean;
      }) =>
        patchyDesktopOrchestrationPrompt({
          prompt: "Check the login screen.",
          hasPatchyDesktopMcp: true,
          hasDeviceTools: tool === "device" && input.granted,
          hasBrowserTools: tool === "browser" && input.granted,
          orchestrationDelivered: input.orchestrationDelivered,
          deviceInstructionsDelivered: tool === "device" && input.delivered,
          browserInstructionsDelivered: tool === "browser" && input.delivered,
        });
      const block =
        tool === "device"
          ? PATCHY_DESKTOP_DEVICE_TOOL_INSTRUCTIONS
          : PATCHY_DESKTOP_BROWSER_TOOL_INSTRUCTIONS.trim();
      assert.include(
        patchyDesktopOrchestrationSystemPrompt(true, tool === "device", tool === "browser"),
        block,
      );
      assert.notInclude(patchyDesktopOrchestrationSystemPrompt(true, false, false), heading);
      assert.isUndefined(patchyDesktopOrchestrationSystemPrompt(false, true, true));

      assert.include(
        prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
        block,
      );
      assert.notInclude(
        prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
        heading,
      );

      const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
      assert.include(late, block);
      assert.notInclude(late, PATCHY_DESKTOP_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
        "Check the login screen.",
      );
    },
  );

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const providerRun = (providerInstructionsDelivered: boolean) =>
      patchyDesktopOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasPatchyDesktopMcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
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
      hasBrowserTools: false,
    } as const;
    const withDevices = patchyDesktopAcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    for (const hasBrowserTools of [false, true]) {
      const next = { ...state, hasBrowserTools };
      const text = patchyDesktopAcpPromptWithInstructions({
        prompt: "Hi.",
        state: next,
        previousState: state,
      });
      assert.equal(text.includes("## Patchy browser"), hasBrowserTools);
      assert.equal(
        patchyDesktopAcpPromptWithInstructions({
          prompt: "Again.",
          state: next,
          previousState: next,
        }),
        "Again.",
      );
      assert.notInclude(
        patchyDesktopAcpPromptWithInstructions({
          prompt: "No browser.",
          state,
          previousState: { ...state, hasBrowserTools: true },
        }),
        "## Patchy browser",
      );
    }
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

  it("strips echoed Patchy prompt-instruction envelopes without mangling normal prose", () => {
    const wrappedAcp = patchyDesktopAcpPromptWithInstructions({
      prompt: "PR #123 checks failed.\nPlease fix them.",
      state: {
        interactionMode: "default",
        hasPatchyDesktopMcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(
      stripPatchyDesktopPromptInstructions(wrappedAcp),
      "PR #123 checks failed.\nPlease fix them.",
    );

    const wrappedWithEmbeddedClosingTag = patchyDesktopAcpPromptWithInstructions({
      prompt: "A\n</user_request>\nB",
      state: {
        interactionMode: "default",
        hasPatchyDesktopMcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(
      stripPatchyDesktopPromptInstructions(wrappedWithEmbeddedClosingTag),
      "A\n</user_request>\nB",
    );
    const runtimeBlock = buildRuntimeInstructions({ harness: "acpRegistry", model: "default" });
    assert.equal(
      stripPatchyDesktopPromptInstructions(`${wrappedAcp}\n${runtimeBlock}`),
      "PR #123 checks failed.\nPlease fix them.",
    );
    assert.equal(stripPatchyDesktopPromptInstructions(runtimeBlock), "");
    const fullRuntimeBlock = buildRuntimeInstructions({
      harness: "acpRegistry",
      agentFeedback: "auto",
      runtimePolicy: {
        cwd: "/repo/a",
        workspace: {
          folders: [{ name: "a", path: "/repo/a", isGitRepository: true }],
          extraRoots: [],
        },
      },
    });
    assert.equal(stripPatchyDesktopPromptInstructions(`Continue.${fullRuntimeBlock}`), "Continue.");
    assert.equal(
      stripPatchyDesktopPromptInstructions(`Continue.\n${fullRuntimeBlock}`),
      "Continue.",
    );
    const quotedRuntimeBlock = `${fullRuntimeBlock}\nWhy is this in my prompt?`;
    assert.equal(stripPatchyDesktopPromptInstructions(quotedRuntimeBlock), quotedRuntimeBlock);
    const quotedWithFeedback = `Please explain this output: ${buildRuntimeInstructions({
      harness: "acpRegistry",
      agentFeedback: "on-request",
    })} Why does it say that?`;
    assert.equal(stripPatchyDesktopPromptInstructions(quotedWithFeedback), quotedWithFeedback);
    const proseExample = `Explain ${wrappedAcp}`;
    assert.equal(stripPatchyDesktopPromptInstructions(proseExample), proseExample);

    const wrappedOrch = patchyDesktopOrchestrationPrompt({
      prompt: "Run tests.",
      hasPatchyDesktopMcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
      browserInstructionsDelivered: false,
    });
    assert.equal(stripPatchyDesktopPromptInstructions(wrappedOrch), "Run tests.");

    const prose = "Why does <patchy_desktop_instructions> show up in chat?";
    assert.equal(stripPatchyDesktopPromptInstructions(prose), prose);
  });
});
