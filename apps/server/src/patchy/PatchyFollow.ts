// Patchy prototype: a conversation whose session was set up under an earlier connection is detached
// before its next message, in one guarded step (the base's detach for a tools change, switches
// unchanged), so its next turn is set up as the connection now; until then its Patchy calls are
// refused (PatchyReach.boundGeneration). Hook: patchyDispatch, through Assistants.
import * as Effect from "effect/Effect";

import { runThreadFor } from "./AssistantRegistry.ts";
import { markDetached, resolvedBeforeConnectionChange } from "./PatchyReach.ts";

/** What following the connection did for a thread. */
export type Followed = "current" | "detached" | "busy";

/**
 * Detaches a stale thread's sessions with `detach`, which the base refuses while the thread has
 * unfinished work: a busy thread stays stale, to be tried again at its next message. A run thread
 * sets up a fresh session every run and needs nothing.
 */
export const followConnection = Effect.fn("PatchyFollow.followConnection")(function* <
  DetachError,
>(input: { readonly threadId: string; readonly detach: Effect.Effect<void, DetachError> }) {
  if (!resolvedBeforeConnectionChange(input.threadId)) return "current" as Followed;
  if (runThreadFor(input.threadId) !== undefined) return "current" as Followed;
  return yield* input.detach.pipe(
    Effect.tap(() => Effect.sync(() => markDetached(input.threadId))),
    Effect.as("detached" as Followed),
    Effect.catch((cause) =>
      Effect.logInfo("A conversation follows the Patchy connection at its next quiet turn", {
        threadId: input.threadId,
        cause: String(cause),
      }).pipe(Effect.as("busy" as Followed)),
    ),
  );
});
