// Patchy prototype: `make_assistant`, how the default assistant makes another, offered only in its
// conversation. It asks through the base's own approval for a built-in tool (McpClientInput's MCP
// elicitation, an approval card in the conversation) and makes nothing without the person's yes
// (AssistantMaker.ts). Registered beside `report` (PatchyMcpTools.ts).
import { OrchestratorMcpFailure } from "@patchy-desktop/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpClientInput from "../mcp/McpClientInput.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { type Ask, makeFromProposal, NOT_HERE } from "./AssistantMaker.ts";
import { MakeAssistantInput } from "./AssistantProposal.ts";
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
    "Make a new assistant for the person, from your proposal. The person sees the proposal and approves or declines it in the app; nothing is made unless they approve. Ask your questions and say the proposal first.",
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

/** The key a client answers the approval by, and calls again with when it is asked by the answer. */
const APPROVAL_KEY = "make-assistant";

/**
 * The base's approval for a built-in tool, asked only where the thread's adapter shows the base's own
 * requests as an approval card with the whole message and passes on the person's answer (Claude and
 * Codex). Elsewhere it may show an empty form or nothing at all, so it is "unavailable".
 */
export const askThePerson: Ask = Effect.fn("PatchyMakeAssistantTool.askThePerson")(function* ({
  message,
  state,
}) {
  const sessions = Option.getOrUndefined(
    yield* Effect.serviceOption(McpClientInput.McpClientInput),
  )?.sessions;
  const thread = Option.getOrUndefined(
    yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
  )?.thread;
  const shown =
    sessions !== undefined &&
    thread !== undefined &&
    (yield* sessions.areApprovalRequestsShown(thread.providerInstanceId));
  if (!shown) return "unavailable" as const;
  return yield* McpClientInput.askApproval({ key: APPROVAL_KEY, state, message });
});

const refusal = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** Proposes the assistant in `input` from the calling conversation, made only on the person's yes. */
export const handleMakeAssistant = Effect.fn("PatchyMakeAssistantTool.handleMakeAssistant")(
  function* (input: MakeAssistantInput) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    if (scope.thread === undefined) return yield* refusal(NOT_HERE);
    return yield* makeFromProposal({
      threadId: scope.thread.threadId,
      proposal: input,
      ask: askThePerson,
    }).pipe(Effect.mapError((error) => refusal(error.message)));
  },
);
