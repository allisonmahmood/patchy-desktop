import type { PatchyStatus } from "@patchy-desktop/contracts";
import { describe, expect, it } from "vite-plus/test";

import { patchyLine, type PatchyWindow } from "./patchySignIn.logic";

const base: PatchyStatus = {
  connected: false,
  state: "signedOut",
  signingIn: false,
  problem: null,
  generation: 0,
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
      text: "Sign-out didn't finish on this computer.",
      action: "retrySignOut",
    });
    expect(line(base, { logout: "pending" }).text).toBe("Signing out…");
    expect(line(base, { logout: "failed" })).toMatchObject({ action: "retryWindowLogout" });
  });

  it("leaves a sign-in in progress to Patchy's own page", () => {
    expect(line({ ...base, signingIn: true })).toEqual({
      text: "Signing in…",
      action: null,
      ok: false,
    });
  });
});
