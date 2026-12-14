// Patchy prototype: what the app says about its Patchy connection, in one line, and the one way out
// it offers, the same in the welcome row, the sidebar and Settings. Pure: from the server's status
// (Patchy's callback and refusals) and the window's own sign-in. While a sign-in waits on the
// person, Patchy's own page says what it needs, in the view or in their own browser.
import { msg } from "gt-react";
import { m } from "~/i18n/messages";
import type { PatchyBuilding, PatchyStatus } from "@patchy-desktop/contracts";

/** The one thing a line offers. */
export type PatchyAction =
  | "signIn"
  | "reconnect"
  | "signInWindow"
  | "openBrowserAgain"
  | "cancelSignIn"
  | "signOut"
  | "signOutWindow"
  | "retry"
  | "retrySignOut"
  | "retryWindowLogout"
  | "finishWindowLogoutHere"
  | "retryWindowCheck"
  | "finishSetup"
  | "reconnectBuilding"
  | "retryBuilding";

export interface PatchyLine {
  readonly text: string;
  readonly action: PatchyAction | null;
  /** A second way out beside `action`, where there must always be one. */
  readonly secondary?: PatchyAction;
  /** Everything as it should be: the row shows its quiet "Signed in". */
  readonly ok: boolean;
  /** The sidebar already shows the sign-in action for this state. */
  readonly signedOut?: true;
}

/**
 * What Patchy's answer to Home says about the window's own sign-in: signed in; a step before Home
 * (new terms to accept, or a company to join); deactivated; signed out; or unknown (no answer).
 */
export type WindowCheck = "signedIn" | "pending" | "deactivated" | "signedOut" | "unknown";

/** What the page Home landed on shows, as the window check reads it. */
export interface HomePage {
  /** How Patchy served it: its navigation's own status. */
  readonly status: number | null;
  readonly path: string;
  /** The account menu every page for a signed-in person carries. */
  readonly accountMenu: boolean;
  /** Patchy's terms prompt, by its form (posting to `/auth/terms`). */
  readonly termsForm: boolean;
  /** Patchy's own sign-out form, which a page carries only for someone with a session. */
  readonly logoutForm: boolean;
}

/**
 * The window's sign-in from the page Home landed on, each of Patchy's pages known by what it is:
 * its door (401); Home with the account menu (200); a step left, Join (after a redirect to
 * `/join`) or the terms prompt (its form); deactivated (403 with Patchy's sign-out form, so a
 * session is there). Anything else, or no page in time (null), is unknown.
 */
export function windowCheckOf(page: HomePage | null): WindowCheck {
  if (page === null) return "unknown";
  if (page.status === 401) return "signedOut";
  if (page.status === 200 && page.accountMenu) return "signedIn";
  if (page.status === 200 && (page.path === "/join" || page.termsForm)) return "pending";
  if (page.status === 403 && page.logoutForm) return "deactivated";
  return "unknown";
}

/**
 * How the window's sign-in from a browser sign-in's code exchange stands, for the connection now:
 * none came for it; being opened or checked (`busy`); the check found the window signed in as the
 * connection's person (`done`); or it found anything else (`failed`).
 */
export type Handoff = "none" | "busy" | "done" | "failed";

/**
 * The client's hand-off for one connection generation: taken, being opened, opened, or opened and
 * since seen to have signed the window in (`confirmed`).
 */
export interface HandoffProgress {
  readonly generation: number | null;
  readonly phase: "taking" | "redeeming" | "settled" | "confirmed" | null;
}

/**
 * The hand-off for connection `generation`, judged only by the window's own check once the address
 * was opened (or none came): arriving somewhere isn't proof.
 */
export function windowHandoff(
  progress: HandoffProgress,
  generation: number | null,
  signIn: PatchyWindow["signIn"],
): Handoff {
  if (progress.phase === null || progress.generation !== generation) return "none";
  // Once it signed the window in, the hand-off is over: a session that ends later is an ordinary
  // signed-out window, which signs in through the browser again.
  if (progress.phase === "confirmed") {
    return signIn === "signedIn" || signIn === "checking" ? "done" : "none";
  }
  if (progress.phase !== "settled" || signIn === "checking") return "busy";
  return signIn === "signedIn" ? "done" : "failed";
}

/**
 * Whether adding this computer may open its approval page in the app. After a browser sign-in, only
 * once the window is checked signed in as the person, since approving it adds the computer as
 * whoever the window is; Finish setting up (`asked`) still opens it once the browser's wait is over.
 */
export function computerStepMayOpen(
  handoff: Handoff,
  asked: boolean,
  browserView: boolean,
): boolean {
  if (handoff === "busy" || (handoff === "failed" && !asked)) return false;
  return !browserView || handoff === "done";
}

/** How the window's own sign-in stands, and how a sign-out's Patchy logout went. */
export interface PatchyWindow {
  readonly signIn: "checking" | "otherAccount" | WindowCheck;
  readonly name: string | null;
  readonly logout: "pending" | "done" | "failed" | "local" | null;
  /** A sign-in waiting on the person's own browser: no view in the app. */
  readonly browserWait: boolean;
  /** The window's sign-in from this connection's browser sign-in. */
  readonly handoff: Handoff;
}

/** Whether the window is known to hold a Patchy session, whatever its state: Sign out ends it. */
export const windowHasSession = (window: PatchyWindow) =>
  window.signIn === "signedIn" ||
  window.signIn === "otherAccount" ||
  window.signIn === "pending" ||
  window.signIn === "deactivated";

/**
 * Whether a sign-out is under way or didn't finish, here or in the window: a new sign-in waits for
 * it, so it never starts over what is left.
 */
export const signOutUnfinished = (status: PatchyStatus, window: PatchyWindow) =>
  status.problem?.kind === "signOutIncomplete" ||
  status.windowLogout !== null ||
  window.logout === "pending" ||
  window.logout === "failed";

/** "A and B" as "A or B", for asking one of them. */
const either = (names: string) => names.replace(/ and ([^,]+)$/, " or $1");

export function patchyLine(status: PatchyStatus, window: PatchyWindow | null): PatchyLine {
  const who =
    status.person !== null && status.company !== null
      ? `${status.person} at ${status.company}`
      : (status.person ?? "Signed in to Patchy");
  if (status.signingIn) {
    return window?.browserWait
      ? {
          text: m(msg("Sign-in continues in your browser.")),
          action: "openBrowserAgain",
          secondary: "cancelSignIn",
          ok: false,
        }
      : { text: m(msg("Signing in…")), action: null, ok: false };
  }
  if (status.problem?.kind === "signOutIncomplete") {
    return {
      text: m(
        msg("Sign-out didn't finish on this computer. Quitting now can bring the sign-in back."),
      ),
      action: "retrySignOut",
      ok: false,
    };
  }
  if (window === null && status.windowLogout !== null) {
    return {
      text: m(msg("Open Patchy Desktop on this computer to finish signing out.")),
      action: null,
      ok: false,
    };
  }
  // The window's logout runs, or resumes after a quit, until Patchy confirms it.
  if (
    !status.connected &&
    (window?.logout === "pending" || (status.windowLogout !== null && window?.logout !== "failed"))
  ) {
    return { text: m(msg("Signing out…")), action: null, ok: false };
  }
  if (!status.connected && window?.logout === "failed") {
    // Never only Try again: finishing it here (Patchy's cookies cleared in the app) always works.
    return {
      text: m(msg("This window couldn't sign out of Patchy.")),
      action: "retryWindowLogout",
      secondary: "finishWindowLogoutHere",
      ok: false,
    };
  }
  switch (status.state) {
    case "unavailable":
      return {
        text: status.requiresDesktop
          ? m(msg("Open Patchy Desktop on this computer to use its saved sign-in."))
          : m(msg("Sign-in to Patchy isn't available here yet.")),
        action: null,
        ok: false,
      };
    case "ended":
      return {
        text: m(msg("Patchy ended this app's connection.")),
        action: "reconnect",
        ok: false,
      };
    case "signedOut":
      switch (status.problem?.kind) {
        case "cancelled":
          return { text: m(msg("Patchy didn't connect this app.")), action: "signIn", ok: false };
        case "expired":
          return { text: m(msg("Sign-in ran out.")), action: "signIn", ok: false };
        case "callbackFailed":
        case "exchangeFailed":
          return { text: m(msg("Sign-in didn't finish.")), action: "signIn", ok: false };
        case "offline":
          return { text: m(msg("Can't reach Patchy.")), action: "signIn", ok: false };
        case "signedOutLocally":
          return {
            text: m(
              msg(
                "Signed out in this app. Patchy couldn't confirm it, so its own session or this computer's login may stay open until it ends.",
              ),
            ),
            action: "signIn",
            ok: false,
          };
        case "signedOutHere":
          return {
            text: m(
              msg(
                "Signed out. Patchy lists this app on Your agents until you disconnect it there.",
              ),
            ),
            action: "signIn",
            ok: false,
          };
        default:
          // No answer about the window either: Sign in stays in the sidebar; this asks again.
          return window?.signIn === "unknown"
            ? {
                text: m(msg("Couldn't check this window's Patchy sign-in.")),
                action: "retryWindowCheck",
                ok: false,
              }
            : {
                text: m(msg("Not signed in to Patchy")),
                action: "signIn",
                ok: false,
                signedOut: true,
              };
      }
    case "connected": {
      if (status.problem?.kind === "agentAccessOff") {
        const admins = status.problem.message;
        return {
          text: m(
            msg`Agent access is off at ${{ company: status.company ?? m(msg("your company")) }}. Ask ${{ contact: admins === null ? m(msg("an admin")) : either(admins) }} to turn it on.`,
          ),
          action: null,
          ok: false,
        };
      }
      if (status.problem?.kind === "offline") {
        return { text: m(msg("Can't reach Patchy right now.")), action: "retry", ok: false };
      }
      // A paired host has an agent account of its own, independent of this window.
      if (window === null) return { text: who, action: null, ok: true };
      if (window.signIn === "signedOut") {
        // Connected, but the browser sign-in didn't sign the window in: one more, in the app.
        if (window.handoff === "failed") {
          return {
            text: m(msg("Connected. Tools in this app need one more sign-in.")),
            action: "signInWindow",
            ok: false,
          };
        }
        // Its session ended since: Sign in again, through the browser where Patchy offers it.
        return {
          text: m(msg("This window is signed out of Patchy.")),
          action: status.browserSignIn ? "signIn" : "signInWindow",
          ok: false,
        };
      }
      if (window.signIn === "pending") {
        // Patchy's own page (terms, or joining a company) is behind All patches; Sign out in Settings.
        return { text: m(msg("This window has a step left in Patchy.")), action: null, ok: false };
      }
      if (window.signIn === "deactivated") {
        return {
          text: m(msg("Your Patchy account is deactivated. Ask an admin to reactivate it.")),
          action: "signOut",
          ok: false,
        };
      }
      if (window.signIn === "unknown") {
        return {
          text: m(msg("Couldn't check this window's Patchy sign-in.")),
          action: "retryWindowCheck",
          ok: false,
        };
      }
      if (window.signIn === "otherAccount") {
        // After a browser sign-in, only the window signs out, then signs in once more in the app.
        return {
          text: m(
            msg`This window is signed in to Patchy as ${{ account: window.name ?? m(msg("someone else")) }}, not ${{ person: status.person ?? m(msg("you")) }}.`,
          ),
          action: window.handoff === "failed" ? "signOutWindow" : "signOut",
          ok: false,
        };
      }
      return { text: who, action: null, ok: window.signIn === "signedIn" };
    }
  }
}

/** Two names that plainly differ: compared as written, ignoring case and spacing. */
const plainlyDiffer = (a: string, b: string) =>
  a.trim().replace(/\s+/g, " ").toLowerCase() !== b.trim().replace(/\s+/g, " ").toLowerCase();

const STOPPED: Record<NonNullable<PatchyStatus["building"]["stopped"]>, string> = {
  denied: "Patchy didn't add this computer.",
  expired: "Adding this computer ran out.",
  // Its completing answer lost: Patchy may have added it all the same.
  lost: "Adding this computer didn't finish. It may already be listed on Your agents, where you can remove it.",
  cli: "The patchy command couldn't be set up.",
};

/**
 * Building in one line, while connected: who this computer builds as once it is ready (a different
 * person than the connection says so, with Sign out), or what stands in the way, with its way out.
 */
export function buildingLine(status: PatchyStatus): PatchyLine | null {
  const building = status.building;
  if (!status.connected || building.state === "off") return null;
  switch (building.state) {
    case "settingUp":
      // Waiting on approval with its page closed: Finish setting up opens it again, with a new code.
      return building.approval === null
        ? { text: m(msg("Setting up building…")), action: null, ok: false }
        : {
            text: m(
              msg`Confirm this computer in Patchy: the code is ${{ code: building.approval.userCode }}.`,
            ),
            action: "finishSetup",
            ok: false,
          };
    case "ready": {
      const account = building.account;
      if (
        account !== null &&
        status.person !== null &&
        plainlyDiffer(account.name, status.person)
      ) {
        return {
          text: m(
            msg`This computer builds as ${{ name: account.name }}, not ${{ person: status.person }}.`,
          ),
          action: "signOut",
          ok: false,
        };
      }
      return {
        text:
          account === null
            ? m(msg("Building is set up."))
            : m(msg`Builds as ${{ name: account.name }} (${{ email: account.email }}).`),
        action: null,
        ok: true,
      };
    }
    case "notSetUp":
      return {
        text:
          building.stopped === null
            ? m(msg("Building isn't set up on this computer."))
            : STOPPED[building.stopped],
        action: "finishSetup",
        ok: false,
      };
    case "expired":
      return {
        text: m(msg("This computer's login ran out.")),
        action: "reconnectBuilding",
        ok: false,
      };
    case "failed":
      return { text: STOPPED.cli, action: "retryBuilding", ok: false };
    case "offline":
      return {
        text: m(msg("Can't reach Patchy to set up building.")),
        action: "retryBuilding",
        ok: false,
      };
  }
}

/** Patchy's answer to New patch's check (null when the check itself failed), and the pushed state then. */
export interface NewPatchCheck {
  readonly building: PatchyBuilding | null;
  readonly beside: PatchyBuilding["state"] | undefined;
}

/**
 * What New patch shows: `checking` until Patchy answers, the form only once building is ready, and
 * building's own line otherwise (`failed` when the check couldn't be made). A pushed state that
 * differs from the one beside the answer is newer, and replaces it.
 */
export function newPatchView(
  check: NewPatchCheck | undefined,
  pushed: PatchyBuilding | null,
): "checking" | "failed" | "form" | PatchyBuilding {
  if (check === undefined) return "checking";
  const building = pushed !== null && pushed.state !== check.beside ? pushed : check.building;
  if (building === null) return "failed";
  return building.state === "ready" ? "form" : building;
}

/** The label of an action's button. */
export const actionLabel: Record<PatchyAction, string> = {
  signIn: "Sign in",
  reconnect: "Reconnect",
  signInWindow: "Sign in",
  openBrowserAgain: "Open again",
  cancelSignIn: "Cancel",
  signOut: "Sign out",
  signOutWindow: "Sign out",
  retry: "Try again",
  retrySignOut: "Try again",
  retryWindowLogout: "Try again",
  finishWindowLogoutHere: "Sign out here",
  retryWindowCheck: "Try again",
  finishSetup: "Finish setting up",
  reconnectBuilding: "Reconnect",
  retryBuilding: "Try again",
};

/** A sign-out's window logout, as the server keeps it. */
export interface PendingWindowLogout {
  readonly origin: string;
  readonly id: string;
}

/** The logout this renderer is running, or ran, for one id: `local` is finished here only. */
export interface LocalWindowLogout {
  readonly id: string | null;
  readonly outcome: "pending" | "done" | "failed" | "local" | null;
}

/**
 * What a client does about the server's pending window logout: run it at the origin it belongs
 * to; tell the server how it finished (confirmed, or here only) until the server lets go of that
 * id; or drop its own state once the server has. A failure waits: Try again, or finish it here.
 */
export function windowLogoutStep(
  pending: PendingWindowLogout | null,
  local: LocalWindowLogout,
):
  | { readonly kind: "none" }
  | { readonly kind: "start"; readonly url: string; readonly id: string }
  | { readonly kind: "acknowledge"; readonly id: string; readonly confirmed: boolean }
  | { readonly kind: "clear" } {
  if (pending === null) return local.id === null ? { kind: "none" } : { kind: "clear" };
  if (local.id !== pending.id) return { kind: "start", url: `${pending.origin}/`, id: pending.id };
  if (local.outcome === "done" || local.outcome === "local") {
    return { kind: "acknowledge", id: pending.id, confirmed: local.outcome === "done" };
  }
  return { kind: "none" };
}
