import { describe, expect, it } from "vite-plus/test";

import {
  PATCHY_DESKTOP_MCP_TOOL_NAMES,
  resolvePatchyDesktopMcpSummaryAction,
  resolvePatchyDesktopMcpToolDefinition,
  resolvePatchyDesktopMcpToolPresentation,
} from "./patchyDesktopMcpToolPresentation.ts";

describe("resolvePatchyDesktopMcpToolPresentation", () => {
  it("recognizes every Patchy tool across provider prefixes and completion suffixes", () => {
    for (const tool of PATCHY_DESKTOP_MCP_TOOL_NAMES) {
      const presentation = resolvePatchyDesktopMcpToolPresentation(tool);
      for (const prefix of [
        "mcp__patchy-desktop__",
        "mcp__patchy_desktop__",
        "mcp__patchydesktop__",
        "Patchy-desktop.",
        "patchy-desktop.",
        "patchy-desktop-direct.",
        "mcp__patchy_desktop_direct__",
        "patchy_desktop/",
        "patchy-desktop:",
        "mcp_patchy-desktop_",
        "Patchy Desktop ",
        "patchy-desktop · ",
      ]) {
        expect(resolvePatchyDesktopMcpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(
        resolvePatchyDesktopMcpToolPresentation(`mcp__another-server__${tool}`),
        tool,
      ).toBeNull();
    }
  });

  it("matches OpenCode 2's per-thread server names, whose thread ids hold underscores", () => {
    expect(
      resolvePatchyDesktopMcpToolPresentation(
        "patchy-desktop-thread_opencode2-adapter_delegate_task",
      )?.displayName,
    ).toBe("Delegate a child task");
    expect(
      resolvePatchyDesktopMcpToolPresentation("patchy-desktop-thread_opencode2-adapter_not_a_tool"),
    ).toBeNull();
  });
});

describe("resolvePatchyDesktopMcpToolDefinition", () => {
  it("labels an action tool call as the action it ran", () => {
    expect(
      resolvePatchyDesktopMcpToolDefinition("mcp__patchy-desktop__preview_act", { action: "type" })
        ?.labels,
    ).toEqual(resolvePatchyDesktopMcpToolDefinition("preview_type")?.labels);
    expect(
      resolvePatchyDesktopMcpToolDefinition("pd_thread_transfer", { action: "fork" })?.displayName,
    ).toBe(resolvePatchyDesktopMcpToolDefinition("pd_thread_fork")?.displayName);
    expect(
      resolvePatchyDesktopMcpToolDefinition("preview_act", { action: "unknown" })?.labels[2],
    ).toBe("Used");
  });
});

describe("resolvePatchyDesktopMcpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(
      resolvePatchyDesktopMcpSummaryAction("mcp__patchy-desktop__pd_queue", { action: "list" }),
    ).toBe("queue-list");
    expect(resolvePatchyDesktopMcpSummaryAction("pd_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolvePatchyDesktopMcpSummaryAction("pd_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolvePatchyDesktopMcpSummaryAction("pd_thread_configure", {})).toBe(
      "thread-configuration",
    );
    expect(
      resolvePatchyDesktopMcpSummaryAction("schedule_task", { scheduledTaskId: "task-1" }),
    ).toBe("schedule-update");
    expect(resolvePatchyDesktopMcpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});
