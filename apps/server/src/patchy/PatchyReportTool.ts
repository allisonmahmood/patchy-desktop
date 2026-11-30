// Patchy prototype: `report`, how a scheduled run ends. It is a tool of the app's own MCP server,
// which already knows the calling thread from the session's credential, so nothing in the call can
// name another run. It is offered only to sessions of a schedule's run thread and refused elsewhere;
// the schedules service records it (AssistantRegistry.ts carries the hook). Hook: McpHttpServer.ts.
import { OrchestratorMcpFailure } from "@patchy-desktop/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { reportForThread, runThreadFor } from "./AssistantRegistry.ts";
import { SUMMARY_MAX_CHARS } from "./AssistantRunRules.ts";

/** `McpSchema.EnabledWhen`: only a session of a schedule's run thread sees `report`. */
const onlyInRunThreads = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return runThreadFor(scope?.thread?.threadId) !== undefined;
};

const ReportTool = Tool.make("report", {
  description:
    "End this scheduled run: what you found or did, and whether the person needs to see it. Call it once, as the last thing you do.",
  parameters: Schema.Struct({
    summary: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(SUMMARY_MAX_CHARS),
    ).annotate({
      description: "A few plain sentences, written for the person. Kept as plain text.",
    }),
    needsAttention: Schema.Boolean.annotate({
      description: "True when it is worth their time; false keeps it quiet, only logged.",
    }),
  }),
  success: Schema.Struct({ message: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Report how this scheduled run went")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, onlyInRunThreads)
  // Claude Code defers MCP tools behind ToolSearch; a run must be able to end without a search.
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

export const ReportToolkit = Toolkit.make(ReportTool);

const refusal = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export const layer = McpToolAccess.toLayer(ReportToolkit, {
  // It changes only this run's own record, never another thread's.
  report: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      if (scope.thread === undefined) {
        return yield* refusal("report only works in a scheduled run.");
      }
      const message = yield* reportForThread(scope.thread.threadId, input).pipe(
        Effect.mapError(refusal),
      );
      return { message };
    }),
  ),
});
