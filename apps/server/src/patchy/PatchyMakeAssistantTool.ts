// Patchy prototype: `make_assistant`, how the default assistant makes another, offered only in its
// conversation. The proposal shows on the app's own card (AssistantProposals.ts) and the call waits
// for Create or Not now, so it works on every agent; nothing is made without Create
// (AssistantMaker.ts). Registered beside `report` (PatchyMcpTools.ts).
import { OrchestratorMcpFailure } from "@patchy-desktop/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { makeFromProposal, NOT_HERE } from "./AssistantMaker.ts";
import { MakeAssistantInput } from "./AssistantProposal.ts";
import * as AssistantProposals from "./AssistantProposals.ts";
import { isDefaultConversation } from "./AssistantRegistry.ts";
import * as Assistants from "./Assistants.ts";
import * as AssistantSchedules from "./AssistantSchedules.ts";

/** `McpSchema.EnabledWhen`: only a session of the default assistant's conversation sees it. */
const onlyInDefaultConversation = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return isDefaultConversation(scope?.thread?.threadId);
};

const MakeAssistantTool = Tool.make("make_assistant", {
  description:
    "Make a new assistant for the person, from your proposal. The person sees it on a card in the app and presses Create or Not now; its schedules get a card of their own once it exists. This call waits for their answer, and nothing is made without it. Ask your questions first.",
  parameters: MakeAssistantInput,
  success: Schema.Struct({ made: Schema.Boolean, message: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    // What the base's write rule reads of the calling thread.
    ThreadManagementService.ThreadManagementService,
    Assistants.Assistants,
    AssistantSchedules.AssistantSchedules,
    AssistantProposals.AssistantProposals,
  ],
})
  .annotate(Tool.Title, "Make another assistant, once the person approves")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, onlyInDefaultConversation)
  // Claude Code defers MCP tools behind ToolSearch; the skill names this one, so it is loaded.
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

export const MakeAssistantToolkit = Toolkit.make(MakeAssistantTool);

const refusal = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** Proposes the assistant in `input` from the calling conversation, made only on the person's Create. */
export const handleMakeAssistant = Effect.fn("PatchyMakeAssistantTool.handleMakeAssistant")(
  function* (input: MakeAssistantInput) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    if (scope.thread === undefined) return yield* refusal(NOT_HERE);
    const proposals = yield* AssistantProposals.AssistantProposals;
    return yield* makeFromProposal({
      threadId: scope.thread.threadId,
      proposal: input,
      ask: proposals.ask,
    }).pipe(Effect.mapError((error) => refusal(error.message)));
  },
);
