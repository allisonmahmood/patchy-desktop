// Patchy prototype: the layer's tools on the app's own MCP server, which knows the calling thread from
// the session's credential: reports, proposals, schedule tools, and the apps door
// (PatchyAppsTools.ts), each offered only where it applies. Hook:
// McpHttpServer.ts registers them outside the set the agent-context budget measures.
import * as Toolkit from "effect/ai/Toolkit";

import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import {
  handleProposeConnectionAccess,
  handleInspectSchedules,
  handleListScheduleTools,
  handleStopSchedule,
  handleMakeAssistant,
  handleProposeSchedule,
  MakeAssistantToolkit,
} from "./PatchyMakeAssistantTool.ts";
import { AppsToolkit, handleCall, handleDescribe, handleSearch } from "./PatchyAppsTools.ts";
import { handleReport, ReportToolkit } from "./PatchyReportTool.ts";

export const PatchyToolkit = Toolkit.merge(ReportToolkit, MakeAssistantToolkit, AppsToolkit);

export const layer = McpToolAccess.toLayer(PatchyToolkit, {
  // Each changes only what belongs to this environment's person, never a linked environment's.
  report: McpToolAccess.writes(handleReport),
  make_assistant: McpToolAccess.writes(handleMakeAssistant),
  propose_connection_access: McpToolAccess.writes(handleProposeConnectionAccess),
  propose_schedule: McpToolAccess.writes(handleProposeSchedule),
  list_schedule_tools: McpToolAccess.reads(handleListScheduleTools),
  inspect_schedules: McpToolAccess.reads(handleInspectSchedules),
  stop_schedule: McpToolAccess.writes(handleStopSchedule),
  // The door answers only a thread whose route goes through it (its own visibility and checks); a
  // call may change something in the person's company, so it is held as a write.
  apps_search: McpToolAccess.reads(handleSearch),
  apps_describe: McpToolAccess.reads(handleDescribe),
  apps_call: McpToolAccess.writes(handleCall),
});
