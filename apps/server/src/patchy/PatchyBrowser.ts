// Patchy prototype: the app's browser shares its profile with the window's Patchy session, so a
// session whose credential was stamped with an earlier sign-in may not drive it as the person signed
// in since (PATCHY.md › Signing in to Patchy). Hook: the preview tools' `invoke`.
import { OrchestratorMcpFailure } from "@patchy-desktop/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import { signedInSince } from "./PatchyReach.ts";

/** What an agent is told when its session was set up as an earlier sign-in. */
export const BROWSER_ACCOUNT_CHANGED =
  "The Patchy account in this app changed after this conversation's session started, so the app's browser, now signed in as the new account, isn't available to it. The person's next message here continues as whoever is signed in now.";

/**
 * Refuses a caller whose credential was stamped with a sign-in that is no longer the current one;
 * an unstamped credential (a session without Patchy) and a current one pass.
 */
export const patchyBrowserGate = (caller: { readonly patchyGeneration?: number | undefined }) =>
  signedInSince(caller.patchyGeneration)
    ? Effect.fail(
        new OrchestratorMcpFailure({ code: "capability_denied", message: BROWSER_ACCOUNT_CHANGED }),
      )
    : Effect.void;
