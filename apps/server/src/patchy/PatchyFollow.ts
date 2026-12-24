// Patchy prototype: a conversation whose session was set up under an earlier connection, with Patchy
// then or now, or before the company's Brain went on or off, is detached before its next message in one guarded step (the base's detach for a
// tools change, switches unchanged), so its next turn is set up as the connection now; until then
// its credential's old stamp is refused. Hook: patchyDispatch, through Assistants.
import * as Effect from "effect/Effect";

import { runThreadFor } from "./AssistantRegistry.ts";
import { followNeeded, markDetached } from "./PatchyReach.ts";

/** What following the connection did for a thread. */
export type Followed = "current" | "detached" | "busy";

/**
 * Detaches a stale thread's sessions with `detach`, which the base refuses while the thread has
 * unfinished work: a busy thread stays stale, to be tried again at its next message. A thread that
 * had no Patchy and gains none (`gainsAccess`, its route read now) is left alone, and a run thread
 * sets up a fresh session every run and needs nothing.
 */
export const followConnection = Effect.fn("PatchyFollow.followConnection")(function* <
  DetachError,
  RouteError,
>(input: {
  readonly threadId: string;
  readonly gainsAccess: Effect.Effect<boolean, RouteError>;
  readonly detach: Effect.Effect<void, DetachError>;
}) {
  // Cheap first: nothing changed since its setup, or it is a run thread.
  if (!followNeeded(input.threadId, true)) return "current" as Followed;
  if (runThreadFor(input.threadId) !== undefined) return "current" as Followed;
  // A route that can't be read now counts as Patchy: following is the safe side.
  const gains = yield* input.gainsAccess.pipe(Effect.orElseSucceed(() => true));
  if (!followNeeded(input.threadId, gains)) return "current" as Followed;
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
