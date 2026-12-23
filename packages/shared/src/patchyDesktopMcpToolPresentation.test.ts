import { describe, expect, it } from "vite-plus/test";

import {
  PATCHY_DESKTOP_MCP_TOOL_NAMES,
  resolvePatchyDesktopMcpSummaryAction,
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
      resolvePatchyDesktopMcpSummaryAction("pd_thread_configure", {
        toolName: "pd_thread_configure",
        args: { modelSelection: { provider: "codex", model: "gpt-5" } },
      }),
    ).toBe("thread-configure");
    expect(
      resolvePatchyDesktopMcpSummaryAction("schedule_task", { scheduledTaskId: "task-1" }),
    ).toBe("schedule-update");
    expect(resolvePatchyDesktopMcpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});
