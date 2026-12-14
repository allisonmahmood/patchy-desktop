// Patchy prototype: signing in and out from the client. Consent opens in the person's own browser when
// the instance hands the window a sign-in at the code exchange, else in the embedded Patchy view
// (inline, or full-window); the server takes the answer. Sign-out drops the connection, then ends
// the window's session through Patchy's own logout (PatchySessionHost), clearing only its cookies.
import { msg } from "gt-react";
import { m } from "~/i18n/messages";
import {
  type AtomCommandResult,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@patchy-desktop/client-runtime/state/runtime";
import { useEffect } from "react";
import { create } from "zustand";

import { DEFAULT_BROWSER_PROFILE_ID, type EnvironmentId } from "@patchy-desktop/contracts";

import { previewBridge } from "~/components/preview/previewBridge";
import { toastManager } from "~/components/ui/toast";
import { isElectron } from "~/env";
import { readLocalApi } from "~/localApi";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";

import {
  patchyCancelBuildingSetup,
  patchyCancelSignIn,
  patchyListPatchesNow,
  patchyRecheckBuilding,
  patchySetUpBuilding,
  patchySignIn,
  patchySignOut,
  patchyTakeWindowSignIn,
  patchyWindowLoggedOut,
  readPatchyStatus,
  recheckPatchyWindow,
  refreshPatchyPatches,
  usePatchySession,
  usePatchyStatus,
  windowSignIn,
} from "./patchyState";
import {
  computerStepMayOpen,
  type HandoffProgress,
  type PatchyWindow,
  windowHandoff,
} from "./patchySignIn.logic";

/** Opens a page in the person's own browser: the desktop's opener, or a new tab. */
export function openInSystemBrowser(url: string) {
  const api = readLocalApi();
  if (api) void api.shell.openExternal(url);
  else window.open(url, "_blank", "noopener");
}

/** Where the sign-in view is showing. */
export const usePatchySignInView = create<{
  readonly view: {
    readonly url: string;
    readonly where: "inline" | "page";
    /** The consent attempt the server is waiting on; null for signing the window in again. */
    readonly attempt: number | null;
    /** Adding this computer: the code Patchy's approval page shows. */
    readonly computer?: string | undefined;
    /**
     * Consent is in the person's own browser: no view shows, the line offers Open again and Cancel.
     * Kept once the attempt is over (`attempt` null) while the window is signed in from it, so
     * adding this computer follows `where` in the app.
     */
    readonly browser?: true;
  } | null;
  /** Whether the server has been seen waiting on this view's attempt, so its end can be told apart. */
  readonly sawWaiting: boolean;
  /** Where adding this computer shows once Patchy gives its code: after consent, or a button. */
  readonly computerWhere: "inline" | "page" | null;
}>(() => ({ view: null, sawWaiting: false, computerWhere: null }));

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
    if (signingIn && view?.attempt != null) usePatchySignInView.setState({ sawWaiting: true });
  }, [signingIn, view]);
  return { view, attemptOver: view?.attempt != null && sawWaiting && !signingIn };
}

/**
 * The window's own logout this renderer runs for the server's pending one (`id`, at `url`, the
 * origin it belongs to), by PatchySessionHost; `round` makes each try (a retry included) a new one.
 */
export const usePatchyWindowLogout = create<{
  readonly url: string | null;
  readonly id: string | null;
  readonly round: number;
  readonly outcome: "pending" | "done" | "failed" | "local" | null;
}>(() => ({ url: null, id: null, round: 0, outcome: null }));

/** Runs the window's Patchy logout `id` at `url` (again). */
export function logOutWindow(url: string, id: string) {
  usePatchyWindowLogout.setState((state) => ({
    url,
    id,
    round: state.round + 1,
    outcome: "pending",
  }));
}

/** Tries the running logout again, where it belongs. */
export function retryWindowLogout() {
  const { url, id } = usePatchyWindowLogout.getState();
  if (url !== null && id !== null) logOutWindow(url, id);
}

/** Drops this renderer's logout once the server no longer has it pending. */
export function clearWindowLogout() {
  usePatchyWindowLogout.setState({ url: null, id: null, outcome: null });
}

const run = <W, A, E>(
  command: Parameters<typeof runAtomCommand<W, A, E>>[1],
  input: W,
): Promise<AtomCommandResult<A, E>> =>
  runAtomCommand(appAtomRegistry, command, input, { reportFailure: false });

/**
 * Starts a sign-in. Through the person's own browser, Patchy's consent page opens there and this
 * returns null; otherwise the view opens on it, and this returns its address. Null when it couldn't
 * start, too.
 */
export async function startPatchySignIn(where: "inline" | "page"): Promise<string | null> {
  const environmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  if (environmentId === null) return null;
  const result = await run(patchySignIn, { environmentId, input: {} });
  if (result._tag === "Failure") {
    const failure = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: failure instanceof Error ? failure.message : m(msg("Sign-in couldn't start")),
    });
    return null;
  }
  // The browser client has no window of its own to sign in: it keeps its own way (the system browser).
  const browser = result.value.route === "browser" && isElectron;
  usePatchySignInView.setState({
    view: {
      url: result.value.authorizeUrl,
      where,
      attempt: result.value.attempt,
      ...(browser ? { browser: true as const } : {}),
    },
    sawWaiting: false,
  });
  if (!browser) return result.value.authorizeUrl;
  openInSystemBrowser(result.value.authorizeUrl);
  return null;
}

/** Opens Patchy's consent page in the person's browser again, while that sign-in still waits. */
export function openBrowserSignInAgain() {
  const { view } = usePatchySignInView.getState();
  if (view?.browser === true && view.attempt !== null) openInSystemBrowser(view.url);
}

/**
 * The window's sign-in from a browser sign-in, as this client runs it: taken from the server once
 * the attempt connected (`taking`), opened in an unseen view on the shared profile (`redeeming`,
 * PatchySessionHost), then left to the window's own check (`settled`). The address lives here only
 * while it is being opened: never logged, stored or shown.
 */
export const usePatchyHandoff = create<
  HandoffProgress & { readonly url: string | null; readonly attempt: number | null }
>(() => ({ generation: null, phase: null, url: null, attempt: null }));

/** Forgets the hand-off, its address included: its connection is no longer the one held. */
const forgetHandoff = () =>
  usePatchyHandoff.setState({ generation: null, phase: null, url: null, attempt: null });

/**
 * The address was opened, or never came, or couldn't be: forgotten here, and the window checked
 * afresh. The check now is the only answer: a check already running is superseded (its answer would
 * predate the address).
 */
export function settleHandoff() {
  const { phase } = usePatchyHandoff.getState();
  if (phase !== "taking" && phase !== "redeeming") return;
  usePatchyHandoff.setState({ url: null, phase: "settled" });
  usePatchySession.setState({ state: "checking", wanted: null });
  recheckPatchyWindow();
}

/**
 * Finishes a sign-in made in the person's browser (PatchySessionHost): the app comes forward; once
 * connected, the window's sign-in is taken and opened unseen, and the view stays until the window's
 * check answers, so adding this computer follows only once the window is signed in as the person.
 */
export function useBrowserSignInFinish() {
  const status = usePatchyStatus();
  const { view, attemptOver } = usePatchySignInProgress();
  const connected = status?.connected === true;
  const generation = status?.generation ?? null;
  const handoff = usePatchyWindow(status?.person ?? null).handoff;
  const building = status?.building.state ?? "off";
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- the server's attempt and the window's check are outside React
  useEffect(() => {
    if (view?.browser !== true) return;
    if (attemptOver && view.attempt !== null) {
      void window.desktopBridge?.revealWindow().catch(() => undefined);
      const environmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
      if (!connected || environmentId === null) {
        usePatchySignInView.setState({ view: null, sawWaiting: false });
        return;
      }
      const attempt = view.attempt;
      usePatchySignInView.setState({ view: { ...view, attempt: null }, sawWaiting: false });
      usePatchyHandoff.setState({ generation, phase: "taking", url: null, attempt });
      void run(patchyTakeWindowSignIn, { environmentId, input: { attempt } }).then((result) => {
        const now = usePatchyHandoff.getState();
        if (now.attempt !== attempt || now.phase !== "taking") return;
        // Signed out, or signed in anew, while the server answered: this address is nobody's now.
        if ((readPatchyStatus()?.generation ?? null) !== generation) return forgetHandoff();
        const url = result._tag === "Success" ? result.value.url : null;
        if (url === null) settleHandoff();
        else usePatchyHandoff.setState({ url, phase: "redeeming" });
      });
      return;
    }
    if (view.attempt !== null || handoff === "busy") return;
    // Signed in as the person, with this computer being added: its step takes the view over.
    if (handoff === "done" && building === "settingUp") return;
    usePatchySignInView.setState({ view: null, sawWaiting: false, computerWhere: null });
  }, [view, attemptOver, connected, generation, handoff, building]);
  const phase = usePatchyHandoff((state) => state.phase);
  const handoffGeneration = usePatchyHandoff((state) => state.generation);
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- the connection and the window's check are outside React
  useEffect(() => {
    // A sign-out or a new sign-in overtook it: nothing of it stays, an unopened address included.
    if (phase !== null && handoffGeneration !== generation) forgetHandoff();
    // It signed the window in: over, so a session ending later isn't read as its failure.
    else if (phase === "settled" && handoff === "done") {
      usePatchyHandoff.setState({ phase: "confirmed" });
    }
  }, [phase, handoffGeneration, generation, handoff]);
}

/** Opens Patchy's sign-in for the window alone, when its session expired but the connection holds. */
export function signInWindow(where: "inline" | "page"): string | null {
  const url = readPatchyStatus()?.signInUrl ?? null;
  if (url === null) return null;
  usePatchySignInView.setState({
    view: { url, where, attempt: null },
    sawWaiting: false,
  });
  return url;
}

/**
 * Closes the sign-in view, and stops what it was waiting on: its own consent attempt (never a newer
 * one), and adding this computer, which building then offers to finish. Full-window, adding this
 * computer starts while the view still holds the consent attempt.
 */
export async function closePatchySignIn() {
  const { view } = usePatchySignInView.getState();
  usePatchySignInView.setState({ view: null, sawWaiting: false, computerWhere: null });
  const environmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  if (environmentId === null || view === null) return;
  if (view.attempt !== null) {
    await run(patchyCancelSignIn, { environmentId, input: { attempt: view.attempt } });
  }
  if (view.computer !== undefined || readPatchyStatus()?.building.state === "settingUp") {
    await run(patchyCancelBuildingSetup, { environmentId, input: {} });
  }
}

/**
 * Sets building up (Finish setting up, Reconnect, Try again); adding this computer shows `where`
 * once Patchy gives its code.
 */
export async function setUpBuilding(where: "inline" | "page", host?: EnvironmentId | null) {
  const primary = appAtomRegistry.get(primaryEnvironmentIdAtom);
  const environmentId = host === undefined ? primary : host;
  if (environmentId === null) return;
  if (environmentId === primary)
    usePatchySignInView.setState({ computerWhere: isElectron ? where : null });
  const result = await run(patchySetUpBuilding, { environmentId, input: {} });
  if (result._tag === "Failure") {
    if (environmentId === primary) usePatchySignInView.setState({ computerWhere: null });
    toastManager.add({ type: "error", title: m(msg("Building couldn't start setting up.")) });
  }
}

/**
 * Adding this computer, in the sign-in view: once consent finishes (or a button asks), the view moves
 * on to Patchy's approval page with the code beside it, and closes when building is ready or stops
 * (full-window, onto Home). PatchySessionHost keeps it running; `openPage` follows a full-window view.
 */
export function useComputerStep(openPage: (url: string) => void) {
  const status = usePatchyStatus();
  const approval = status?.building.approval ?? null;
  const state = status?.building.state ?? "off";
  const homeUrl = status?.homeUrl ?? null;
  const handoff = usePatchyWindow(status?.person ?? null).handoff;
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- the server's device login is outside React
  useEffect(() => {
    const { view, computerWhere } = usePatchySignInView.getState();
    if (!computerStepMayOpen(handoff, computerWhere !== null, view?.browser === true)) return;
    if (approval !== null) {
      const where = view?.where ?? computerWhere;
      if (where === null || view?.computer === approval.userCode) return;
      usePatchySignInView.setState({
        view: { url: approval.verificationUrl, where, attempt: null, computer: approval.userCode },
        sawWaiting: false,
        computerWhere: where,
      });
      if (where === "page") openPage(approval.verificationUrl);
      return;
    }
    if (state === "settingUp") {
      // Consent finished with building to set up, before Patchy gave the code: the view waits.
      if (view !== null && computerWhere === null) {
        usePatchySignInView.setState({ computerWhere: view.where });
      }
      return;
    }
    if (view?.computer === undefined && computerWhere === null) return;
    // Ready, or stopped (the line says why): the computer view is done.
    usePatchySignInView.setState({
      view: view?.computer === undefined ? view : null,
      sawWaiting: false,
      computerWhere: null,
    });
    if (view?.computer !== undefined && view.where === "page" && homeUrl !== null)
      openPage(homeUrl);
  }, [approval, state, homeUrl, openPage, handoff]);
}

/**
 * Signs out: the connection here first (agents lose Patchy at once), then, once its saved pair can
 * no longer load, the window's own session. A sign-out that didn't finish stops there and says so,
 * to be tried again. Patchy keeps listing the connection on Your agents until disconnected there.
 */
export async function signOutOfPatchy() {
  const environmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  if (environmentId === null) return;
  usePatchySignInView.setState({ view: null, sawWaiting: false });
  const result = await run(patchySignOut, { environmentId, input: {} });
  // The server now holds the window's logout pending; PatchySessionHost runs it from the status.
  if (result._tag === "Failure") {
    toastManager.add({ type: "error", title: m(msg("Sign-out didn't reach this app's server.")) });
  }
}

/**
 * Tells the server the window's logout `id` finished (confirmed by Patchy, or here only): whether
 * it heard. Safe to repeat; PatchySessionHost tries again until the server lets go of that id.
 */
export async function windowLoggedOut(id: string, confirmed: boolean): Promise<boolean> {
  const environmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  if (environmentId === null) return false;
  const result = await run(patchyWindowLoggedOut, { environmentId, input: { id, confirmed } });
  return result._tag === "Success";
}

/**
 * Finishes a window logout Patchy couldn't confirm, here only: clears Patchy's cookies for the
 * origin it belongs to in the app's profile (nothing else of the profile); PatchySessionHost then
 * tells the server, as it does a confirmed one, until the server lets go of that id.
 */
export async function finishWindowLogoutHere() {
  const environmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  const pending = readPatchyStatus()?.windowLogout ?? null;
  if (environmentId === null || pending === null) return;
  const cleared = await (
    previewBridge?.clearCookies(environmentId, DEFAULT_BROWSER_PROFILE_ID, pending.origin) ??
    Promise.resolve()
  )
    .then(() => true)
    .catch(() => false);
  if (!cleared) {
    toastManager.add({
      type: "error",
      title: m(msg("Patchy's cookies couldn't be cleared here.")),
    });
    return;
  }
  usePatchyWindowLogout.setState({ url: `${pending.origin}/`, id: pending.id, outcome: "local" });
  recheckPatchyWindow();
}

/** Whether this computer's login still works, asked of Patchy: building then, or null if unknown. */
export async function recheckBuilding(host?: EnvironmentId | null) {
  const environmentId = host === undefined ? appAtomRegistry.get(primaryEnvironmentIdAtom) : host;
  if (environmentId === null) return null;
  const result = await run(patchyRecheckBuilding, { environmentId, input: {} });
  return result._tag === "Success" ? result.value : null;
}

/** Asks Patchy again, after it couldn't be reached: the tool list does, and the status follows. */
export async function retryPatchy() {
  const environmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  if (environmentId === null) return;
  await run(patchyListPatchesNow, { environmentId, input: { refresh: true } });
  refreshPatchyPatches();
}

/**
 * Signs the window alone out of Patchy, through Patchy's own logout, and keeps the connection: a
 * browser sign-in left it signed in as someone else. PatchySessionHost runs it; the window's check
 * follows, and the line then offers the one more sign-in.
 */
export function signOutWindowOnly() {
  const home = readPatchyStatus()?.homeUrl ?? null;
  if (home === null) return;
  usePatchyWindowLogout.setState((state) => ({
    url: home,
    id: null,
    round: state.round + 1,
    outcome: "pending",
  }));
}

/** How the window's sign-in and a sign-out's Patchy logout stand, for patchyLine. */
export function usePatchyWindow(person: string | null): PatchyWindow {
  const session = usePatchySession();
  const logout = usePatchyWindowLogout((state) => state.outcome);
  const generation = usePatchyStatus()?.generation ?? null;
  const progress = usePatchyHandoff();
  const browserWait = usePatchySignInView(
    (state) => state.view?.browser === true && state.view.attempt !== null,
  );
  const signIn = windowSignIn(session, person);
  const handoff = windowHandoff(progress, generation, signIn);
  return {
    // While the window is being signed in from a browser sign-in, it reads as being checked.
    signIn: handoff === "busy" ? "checking" : signIn,
    name: session.account?.name ?? null,
    logout,
    browserWait,
    handoff,
  };
}
