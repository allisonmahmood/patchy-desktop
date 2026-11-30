// Patchy prototype: the layer's tools on the app's own MCP server, which knows the calling thread from
// the session's credential: `report` (run threads), offered only there and refused elsewhere. Hook:
// McpHttpServer.ts registers them beside the server's tools, outside the set the agent-context
// budget measures.
import { Toolkit } from "effect/ai";

import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { handleReport, ReportToolkit } from "./PatchyReportTool.ts";

export const PatchyToolkit = Toolkit.merge(ReportToolkit);

export const layer = McpToolAccess.toLayer(PatchyToolkit, {
  // It changes only what belongs to this environment's person, never a linked environment's.
  report: McpToolAccess.writes(handleReport),
});
