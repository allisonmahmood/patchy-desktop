import type { PatchyStatus } from "@patchy-desktop/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type HomePage,
  patchyLine,
  type PatchyWindow,
  signOutUnfinished,
  windowCheckOf,
  windowHasSession,
} from "./patchySignIn.logic";

const base: PatchyStatus = {
  connected: false,
  state: "signedOut",
  signingIn: false,
  problem: null,
  generation: 0,
  windowLogoutPending: false,
  building: false,
  person: null,
  email: null,
  company: null,
  instanceUrl: "https://cloud.patchyhq.com",
  homeUrl: "https://cloud.patchyhq.com/",
  signInUrl: "https://cloud.patchyhq.com/login?return=%2F",
  projectsFolder: null,
};
const connected: PatchyStatus = {
  ...base,
  connected: true,
  state: "connected",
  generation: 1,
  person: "Jordan Lee",
  company: "Brightline",
};
const signedIn: PatchyWindow = { signIn: "signedIn", name: "Jordan Lee", logout: null };
const line = (status: PatchyStatus, window: Partial<PatchyWindow> = {}) =>
  patchyLine(status, { ...signedIn, ...window });

describe("the connection in one line", () => {
  it("names who the app acts as once its window is checked signed in", () => {
    expect(line(connected)).toEqual({ text: "Jordan Lee at Brightline", action: null, ok: true });
    expect(line(connected, { signIn: "checking" }).ok).toBe(false);
    expect(line(connected, { signIn: "signedOut" })).toMatchObject({ action: "signInWindow" });
    expect(line(connected, { signIn: "otherAccount", name: "Priya Shah" }).text).toBe(
      "This window is signed in to Patchy as Priya Shah, not Jordan Lee.",
    );
  });

  it("says what Patchy's answers said, each with its way out", () => {
    expect(line({ ...base, state: "unavailable" }).action).toBeNull();
    expect(line({ ...base, state: "ended" })).toMatchObject({ action: "reconnect" });
    // A no from the callback is all the app knows: the person's Deny, or agent access off.
    expect(line({ ...base, problem: { kind: "cancelled", message: null } }).text).toBe(
      "Patchy didn't connect this app.",
    );
    for (const kind of ["expired", "callbackFailed", "exchangeFailed", "offline"] as const) {
      expect(line({ ...base, problem: { kind, message: null } }).action).toBe("signIn");
    }
    expect(line({ ...base, problem: { kind: "signedOutHere", message: null } }).text).toContain(
      "Your agents",
    );
    expect(
      line({
        ...connected,
        problem: { kind: "agentAccessOff", message: "Allison Mahmood and Robin Chen" },
      }).text,
    ).toBe("Agent access is off at Brightline. Ask Allison Mahmood or Robin Chen to turn it on.");
    expect(line({ ...connected, problem: { kind: "agentAccessOff", message: null } }).text).toBe(
      "Agent access is off at Brightline. Ask an admin to turn it on.",
    );
    expect(line({ ...connected, problem: { kind: "offline", message: null } }).action).toBe(
      "retry",
    );
  });

  it("never says signed out until it is, here and in the window", () => {
    expect(line({ ...base, problem: { kind: "signOutIncomplete", message: null } })).toMatchObject({
      text: "Sign-out didn't finish on this computer. Quitting now can bring the sign-in back.",
      action: "retrySignOut",
    });
    // An ended connection whose pair couldn't be forgotten still offers the way out.
    expect(
      line({ ...base, state: "ended", problem: { kind: "signOutIncomplete", message: null } }),
    ).toMatchObject({ action: "retrySignOut" });
    // A window logout the server kept across a quit is finished before anything else.
    expect(line({ ...base, windowLogoutPending: true }, { logout: null }).text).toBe(
      "Signing out…",
    );
    expect(line({ ...base, windowLogoutPending: true }, { logout: "failed" })).toMatchObject({
      action: "retryWindowLogout",
    });
    expect(line(base, { logout: "pending" }).text).toBe("Signing out…");
    expect(line(base, { logout: "failed" })).toMatchObject({ action: "retryWindowLogout" });
  });

  it("keeps a way out of every window state a check can find", () => {
    expect(line(connected, { signIn: "pending" }).text).toBe(
      "This window has a step left in Patchy.",
    );
    expect(line(connected, { signIn: "deactivated" })).toMatchObject({ action: "signOut" });
    expect(line(connected, { signIn: "unknown" })).toMatchObject({ action: "retryWindowCheck" });
    // Not connected, a check that got no answer can be asked again; Sign in stays in the sidebar.
    expect(line(base, { signIn: "unknown" })).toMatchObject({ action: "retryWindowCheck" });
    for (const signIn of ["signedIn", "otherAccount", "pending", "deactivated"] as const) {
      expect(windowHasSession({ ...signedIn, signIn })).toBe(true);
    }
    expect(windowHasSession({ ...signedIn, signIn: "signedOut" })).toBe(false);
  });

  it("holds a new sign-in back while a sign-out is under way or unfinished", () => {
    expect(signOutUnfinished(base, signedIn)).toBe(false);
    expect(
      signOutUnfinished(
        { ...base, problem: { kind: "signOutIncomplete", message: null } },
        signedIn,
      ),
    ).toBe(true);
    expect(signOutUnfinished(base, { ...signedIn, logout: "pending" })).toBe(true);
    expect(signOutUnfinished(base, { ...signedIn, logout: "failed" })).toBe(true);
    expect(signOutUnfinished({ ...base, windowLogoutPending: true }, signedIn)).toBe(true);
  });

  it("leaves a sign-in in progress to Patchy's own page", () => {
    expect(line({ ...base, signingIn: true })).toEqual({
      text: "Signing in…",
      action: null,
      ok: false,
    });
  });
});

describe("the window's sign-in, from the page Home landed on", () => {
  const page = (overrides: Partial<HomePage>): HomePage => ({
    status: 200,
    path: "/",
    accountMenu: false,
    termsForm: false,
    logoutForm: false,
    ...overrides,
  });

  it("knows each of Patchy's pages by what it is", () => {
    expect(windowCheckOf(page({ accountMenu: true, logoutForm: true }))).toBe("signedIn");
    // Join, after Home's redirect, and the terms prompt Home serves itself: a step left.
    expect(windowCheckOf(page({ path: "/join", logoutForm: true }))).toBe("pending");
    expect(windowCheckOf(page({ termsForm: true, logoutForm: true }))).toBe("pending");
    expect(windowCheckOf(page({ status: 401 }))).toBe("signedOut");
    // Deactivated, by Patchy's sign-out form on its 403: a session is there to end.
    expect(windowCheckOf(page({ status: 403, logoutForm: true }))).toBe("deactivated");
  });

  it("calls anything it doesn't recognise unknown, never a state it can't prove", () => {
    // A 200 without the account menu, Join or the terms form (a changed menu, say).
    expect(windowCheckOf(page({}))).toBe("unknown");
    // A 403 without a session's sign-out form.
    expect(windowCheckOf(page({ status: 403 }))).toBe("unknown");
    expect(windowCheckOf(page({ status: 502 }))).toBe("unknown");
    // No page in time.
    expect(windowCheckOf(null)).toBe("unknown");
  });
});
