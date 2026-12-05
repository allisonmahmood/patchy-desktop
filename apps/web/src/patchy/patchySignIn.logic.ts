// Patchy prototype: what the app says about its Patchy connection, in one line, and the one way out
// it offers. The welcome row, the sidebar and Settings all speak from here, so a state reads the
// same wherever it shows. Pure: from the server's status, the window's own sign-in, and the title
// of the page Patchy shows in the sign-in view.
import type { PatchyStatus } from "@patchy-desktop/contracts";

/** What Patchy's page in the sign-in view is, from its title (Patchy's own words). */
export type SignInPage =
  | { readonly kind: "consent" }
  | { readonly kind: "accessOff"; readonly company: string }
  | { readonly kind: "noCompany" }
  | { readonly kind: "terms" }
  | { readonly kind: "deactivated" }
  | { readonly kind: "ranOut" }
  | { readonly kind: "refused" }
  | { readonly kind: "other" };

export function signInPageOf(title: string | null): SignInPage {
  const text = (title ?? "").trim();
  if (/^Let .+ use .+ patches as you\?$/.test(text)) return { kind: "consent" };
  const off = /^Agent access is off at (.+)$/.exec(text);
  if (off !== null) return { kind: "accessOff", company: off[1]! };
  if (text === "Create your company" || text.startsWith("Join ")) return { kind: "noCompany" };
  if (/^We.ve updated our terms$/.test(text)) return { kind: "terms" };
  if (text === "Your account is deactivated") return { kind: "deactivated" };
  if (text === "This request has run out") return { kind: "ranOut" };
  if (/^This app can.t connect$/.test(text)) return { kind: "refused" };
  return { kind: "other" };
}

/** The one thing the line offers: start a sign-in, sign the window in again, sign out, or retry. */
export type PatchyAction = "signIn" | "reconnect" | "signInWindow" | "signOut" | "retry";

export interface PatchyLine {
  readonly text: string;
  readonly action: PatchyAction | null;
  /** Whether everything is as it should be: the row shows its quiet "Signed in". */
  readonly ok: boolean;
}

/**
 * The connection in one line. `window` is how the app's own browser profile is signed in;
 * `page` is what the sign-in view shows while a sign-in waits on the person.
 */
export function patchyLine(
  status: PatchyStatus,
  window: "checking" | "signedIn" | "otherAccount" | "signedOut",
  windowName: string | null,
  page: SignInPage,
): PatchyLine {
  const who =
    status.person !== null && status.company !== null
      ? `${status.person} at ${status.company}`
      : (status.person ?? "Signed in to Patchy");
  if (status.signingIn) {
    switch (page.kind) {
      case "accessOff":
        return {
          text: `Agent access is off at ${page.company}. An admin can turn it on.`,
          action: null,
          ok: false,
        };
      case "noCompany":
        return { text: "You're not in a company on Patchy yet.", action: null, ok: false };
      case "terms":
        return { text: "Accept Patchy's updated terms to go on.", action: null, ok: false };
      case "deactivated":
        return {
          text: "Your Patchy account is deactivated. Ask an admin to reactivate it.",
          action: null,
          ok: false,
        };
      case "ranOut":
        return { text: "Sign-in ran out.", action: "signIn", ok: false };
      case "refused":
        return { text: "Patchy refused this app's sign-in.", action: "signIn", ok: false };
      default:
        return { text: "Signing in…", action: null, ok: false };
    }
  }
  switch (status.state) {
    case "unavailable":
      return { text: "Sign-in to Patchy isn't available here yet.", action: null, ok: false };
    case "ended":
      return { text: "Patchy ended this app's connection.", action: "reconnect", ok: false };
    case "signedOut":
      switch (status.problem?.kind) {
        case "cancelled":
          return { text: "Sign-in was cancelled.", action: "signIn", ok: false };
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
    case "connected":
      if (status.problem?.kind === "agentAccessOff") {
        return {
          text: `Agent access is off at ${status.company ?? "your company"}. Ask an admin to turn it on.`,
          action: null,
          ok: false,
        };
      }
      if (status.problem?.kind === "offline") {
        return { text: "Can't reach Patchy right now.", action: "retry", ok: false };
      }
      if (window === "signedOut") {
        return { text: "This window is signed out of Patchy.", action: "signInWindow", ok: false };
      }
      if (window === "otherAccount") {
        return {
          text: `This window is signed in to Patchy as ${windowName ?? "someone else"}, not ${status.person ?? "you"}.`,
          action: "signOut",
          ok: false,
        };
      }
      return { text: who, action: null, ok: window === "signedIn" };
  }
}

/** The label of an action's button. */
export const actionLabel: Record<PatchyAction, string> = {
  signIn: "Sign in",
  reconnect: "Reconnect",
  signInWindow: "Sign in",
  signOut: "Sign out",
  retry: "Try again",
};
