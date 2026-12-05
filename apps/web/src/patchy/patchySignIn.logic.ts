// Patchy prototype: what the app says about its Patchy connection, in one line, and the one way out
// it offers, the same in the welcome row, the sidebar and Settings. Pure: from the server's status
// (whose outcomes come from Patchy's callback and its structured refusals) and the window's own
// sign-in. While a sign-in waits on the person, Patchy's own page in the view says what it needs.
import type { PatchyStatus } from "@patchy-desktop/contracts";

/** The one thing a line offers. */
export type PatchyAction =
  | "signIn"
  | "reconnect"
  | "signInWindow"
  | "signOut"
  | "retry"
  | "retrySignOut"
  | "retryWindowLogout"
  | "retryWindowCheck";

export interface PatchyLine {
  readonly text: string;
  readonly action: PatchyAction | null;
  /** Everything as it should be: the row shows its quiet "Signed in". */
  readonly ok: boolean;
}

/**
 * What Patchy's answer to Home says about the window's own sign-in: signed in; a step before Home
 * (new terms to accept, or a company to join); deactivated; signed out; or unknown (no answer).
 */
export type WindowCheck = "signedIn" | "pending" | "deactivated" | "signedOut" | "unknown";

/**
 * The window's sign-in from the page Home landed on, read from how Patchy served it: its door answers
 * 401; a deactivated person, who still holds a session, 403; a page for someone signed in 200, which
 * is Home when it carries the account menu and otherwise a step before it (the terms prompt, or Join
 * after a redirect). Anything else, or no page in time (null), is unknown.
 */
export function windowCheckOf(
  page: { readonly status: number | null; readonly accountMenu: boolean } | null,
): WindowCheck {
  if (page === null) return "unknown";
  if (page.status === 401) return "signedOut";
  if (page.status === 403) return "deactivated";
  if (page.status === 200) return page.accountMenu ? "signedIn" : "pending";
  return "unknown";
}

/** How the window's own sign-in stands, and how a sign-out's Patchy logout went. */
export interface PatchyWindow {
  readonly signIn: "checking" | "otherAccount" | WindowCheck;
  readonly name: string | null;
  readonly logout: "pending" | "done" | "failed" | null;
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
  window.logout === "pending" ||
  window.logout === "failed";

/** "A and B" as "A or B", for asking one of them. */
const either = (names: string) => names.replace(/ and ([^,]+)$/, " or $1");

export function patchyLine(status: PatchyStatus, window: PatchyWindow): PatchyLine {
  const who =
    status.person !== null && status.company !== null
      ? `${status.person} at ${status.company}`
      : (status.person ?? "Signed in to Patchy");
  if (status.signingIn) return { text: "Signing in…", action: null, ok: false };
  if (status.problem?.kind === "signOutIncomplete") {
    return { text: "Sign-out didn't finish on this computer.", action: "retrySignOut", ok: false };
  }
  if (!status.connected && window.logout === "pending") {
    return { text: "Signing out…", action: null, ok: false };
  }
  if (!status.connected && window.logout === "failed") {
    return {
      text: "This window couldn't sign out of Patchy.",
      action: "retryWindowLogout",
      ok: false,
    };
  }
  switch (status.state) {
    case "unavailable":
      return { text: "Sign-in to Patchy isn't available here yet.", action: null, ok: false };
    case "ended":
      return { text: "Patchy ended this app's connection.", action: "reconnect", ok: false };
    case "signedOut":
      switch (status.problem?.kind) {
        case "cancelled":
          return { text: "Patchy didn't connect this app.", action: "signIn", ok: false };
        case "expired":
          return { text: "Sign-in ran out.", action: "signIn", ok: false };
        case "callbackFailed":
        case "exchangeFailed":
          return { text: "Sign-in didn't finish.", action: "signIn", ok: false };
        case "offline":
          return { text: "Can't reach Patchy.", action: "signIn", ok: false };
        case "signedOutHere":
          return {
            text: "Signed out. Patchy lists this app on Your agents until you disconnect it there.",
            action: "signIn",
            ok: false,
          };
        default:
          return { text: "Not signed in to Patchy", action: "signIn", ok: false };
      }
    case "connected": {
      if (status.problem?.kind === "agentAccessOff") {
        const admins = status.problem.message;
        return {
          text: `Agent access is off at ${status.company ?? "your company"}. ${admins === null ? "Ask an admin" : `Ask ${either(admins)}`} to turn it on.`,
          action: null,
          ok: false,
        };
      }
      if (status.problem?.kind === "offline") {
        return { text: "Can't reach Patchy right now.", action: "retry", ok: false };
      }
      if (window.signIn === "signedOut") {
        return { text: "This window is signed out of Patchy.", action: "signInWindow", ok: false };
      }
      if (window.signIn === "pending") {
        // Patchy's own page (terms, or joining a company) is behind All patches; Sign out in Settings.
        return { text: "This window has a step left in Patchy.", action: null, ok: false };
      }
      if (window.signIn === "deactivated") {
        return {
          text: "Your Patchy account is deactivated. Ask an admin to reactivate it.",
          action: "signOut",
          ok: false,
        };
      }
      if (window.signIn === "unknown") {
        return {
          text: "Couldn't check this window's Patchy sign-in.",
          action: "retryWindowCheck",
          ok: false,
        };
      }
      if (window.signIn === "otherAccount") {
        return {
          text: `This window is signed in to Patchy as ${window.name ?? "someone else"}, not ${status.person ?? "you"}.`,
          action: "signOut",
          ok: false,
        };
      }
      return { text: who, action: null, ok: window.signIn === "signedIn" };
    }
  }
}

/** The label of an action's button. */
export const actionLabel: Record<PatchyAction, string> = {
  signIn: "Sign in",
  reconnect: "Reconnect",
  signInWindow: "Sign in",
  signOut: "Sign out",
  retry: "Try again",
  retrySignOut: "Try again",
  retryWindowLogout: "Try again",
  retryWindowCheck: "Try again",
};
