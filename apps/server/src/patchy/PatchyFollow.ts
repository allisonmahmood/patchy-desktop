// Patchy prototype: a conversation's live session follows a sign-in, sign-out or ending. A thread
// whose session was resolved under an earlier connection is detached before its next message, by
// the base's own seam (its tool overrides flipped and set back), so its next turn starts with the
// tools and instructions of the connection now. Hook: patchyDispatch, through Assistants.
import { PATCHY_MCP_SERVER_NAME, type ThreadToolOverrides } from "@patchy-desktop/contracts";
import * as Effect from "effect/Effect";

import { runThreadFor } from "./AssistantRegistry.ts";
import { markCaughtUp, resolvedBeforeConnectionChange, switchedOn } from "./PatchyReach.ts";

/** What following the connection did for a thread. */
export type Followed = "current" | "detached" | "busy";

/**
 * Detaches a stale thread's sessions: `dispatch` sets its overrides with Patchy's switch flipped,
 * then back exactly as they were. A busy thread refuses and stays stale, to be tried again at its
 * next message; a run thread starts a fresh session every run and needs nothing.
 */
export const followConnection = Effect.fn("PatchyFollow.followConnection")(function* <
  ReadError,
  DispatchError,
>(input: {
  readonly threadId: string;
  readonly overrides: Effect.Effect<ThreadToolOverrides | undefined, ReadError>;
  readonly dispatch: (toolOverrides: ThreadToolOverrides) => Effect.Effect<void, DispatchError>;
}) {
  if (!resolvedBeforeConnectionChange(input.threadId)) return "current" as Followed;
  if (runThreadFor(input.threadId) !== undefined) {
    markCaughtUp(input.threadId);
    return "current" as Followed;
  }
  const read = yield* input.overrides.pipe(Effect.result);
  if (read._tag === "Failure") return "busy" as Followed;
  const restored: ThreadToolOverrides = read.success ?? {};
  const flipped: ThreadToolOverrides = {
    ...restored,
    mcpServers: { ...restored.mcpServers, [PATCHY_MCP_SERVER_NAME]: !switchedOn(restored) },
  };
  // The flip detaches; setting them back (retried, since a flip left standing changes the switch)
  // leaves the stored overrides as they were.
  return yield* input.dispatch(flipped).pipe(
    Effect.andThen(input.dispatch(restored).pipe(Effect.retry({ times: 2 }))),
    Effect.tap(() => Effect.sync(() => markCaughtUp(input.threadId))),
    Effect.as("detached" as Followed),
    Effect.catch((cause) =>
      Effect.logInfo("A conversation follows the Patchy connection at its next quiet turn", {
        threadId: input.threadId,
        cause: String(cause),
      }).pipe(Effect.as("busy" as Followed)),
    ),
  );
});
