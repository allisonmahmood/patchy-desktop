// Patchy prototype: signing in and out from the client. Patchy's consent page opens as a top-level page
// in the embedded Patchy view (inline in the welcome row, or full-window); the server takes the
// answer. Sign-out drops the connection, then ends the window's session through Patchy's own logout
// (PatchySessionHost), which clears Patchy's cookies and nothing else.
import {
  type AtomCommandResult,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@patchy-desktop/client-runtime/state/runtime";
import { useEffect } from "react";
import { create } from "zustand";

import { toastManager } from "~/components/ui/toast";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";

import {
  patchyCancelSignIn,
  patchySignIn,
  patchySignOut,
  readPatchyStatus,
  refreshPatchyStatus,
  usePatchySession,
  usePatchyStatus,
} from "./patchyState";

/** Where the sign-in view is showing, and Patchy's page in it. */
export const usePatchySignInView = create<{
  readonly view: {
    readonly url: string;
    readonly where: "inline" | "page";
    /** A consent attempt, which the server is waiting on; null for signing the window in again. */
    readonly attempt: boolean;
  } | null;
  readonly pageTitle: string | null;
  /** Whether the server has been seen waiting on this view's attempt, so its end can be told apart. */
  readonly sawWaiting: boolean;
}>(() => ({ view: null, pageTitle: null, sawWaiting: false }));

/**
 * The sign-in view and whether its consent attempt is over: the server stopped waiting on it,
 * having been seen waiting (a status read just after starting can still predate it).
 */
export function usePatchySignInProgress() {
  const signingIn = usePatchyStatus()?.signingIn ?? false;
  const view = usePatchySignInView((state) => state.view);
  const sawWaiting = usePatchySignInView((state) => state.sawWaiting);
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- the server's attempt is outside React
  useEffect(() => {
    if (signingIn && view?.attempt === true) usePatchySignInView.setState({ sawWaiting: true });
  }, [signingIn, view]);
  return { view, attemptOver: view?.attempt === true && sawWaiting && !signingIn };
}

/** The window's own logout, asked for by a sign-out and run by PatchySessionHost. */
export const usePatchyWindowLogout = create<{
  readonly url: string | null;
  readonly outcome: "pending" | "done" | "failed" | null;
}>(() => ({ url: null, outcome: null }));

const run = <W, A, E>(
  command: Parameters<typeof runAtomCommand<W, A, E>>[1],
  input: W,
): Promise<AtomCommandResult<A, E>> =>
  runAtomCommand(appAtomRegistry, command, input, { reportFailure: false });

/** Starts a sign-in; the view opens on Patchy's consent page. Returns the page's address, or null. */
export async function startPatchySignIn(where: "inline" | "page"): Promise<string | null> {
  const environmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  if (environmentId === null) return null;
  const result = await run(patchySignIn, { environmentId, input: {} });
  refreshPatchyStatus();
  if (result._tag === "Failure") {
    const failure = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: failure instanceof Error ? failure.message : "Sign-in couldn't start",
    });
    return null;
  }
  usePatchySignInView.setState({
    view: { url: result.value.authorizeUrl, where, attempt: true },
    pageTitle: null,
    sawWaiting: false,
  });
  return result.value.authorizeUrl;
}

/** Opens Patchy's sign-in for the window alone, when its session expired but the connection holds. */
export function signInWindow(where: "inline" | "page"): string | null {
  const url = readPatchyStatus()?.signInUrl ?? null;
  if (url === null) return null;
  usePatchySignInView.setState({
    view: { url, where, attempt: false },
    pageTitle: null,
    sawWaiting: false,
  });
  return url;
}

/** Closes the sign-in view, and stops a consent attempt still waiting on the person. */
export async function closePatchySignIn() {
  const { view } = usePatchySignInView.getState();
  usePatchySignInView.setState({ view: null, pageTitle: null, sawWaiting: false });
  const environmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  if (view?.attempt === true && environmentId !== null) {
    await run(patchyCancelSignIn, { environmentId, input: {} });
    refreshPatchyStatus();
  }
}

/**
 * Signs out: the connection here first (agents lose Patchy at once), then the window's own
 * session. Patchy keeps listing the connection on Your agents until the person disconnects it.
 */
export async function signOutOfPatchy() {
  const environmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  if (environmentId === null) return;
  const homeUrl = readPatchyStatus()?.homeUrl ?? null;
  await run(patchySignOut, { environmentId, input: {} });
  usePatchySignInView.setState({ view: null, pageTitle: null, sawWaiting: false });
  usePatchySession.setState({ state: "signedOut", account: null });
  usePatchyWindowLogout.setState(
    homeUrl === null ? { url: null, outcome: null } : { url: homeUrl, outcome: "pending" },
  );
  refreshPatchyStatus();
}
