import type { PatchyStatus } from "@patchy-desktop/contracts";
import { describe, expect, it } from "vite-plus/test";

import { patchyLine, signInPageOf } from "./patchySignIn.logic";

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
const line = (
  status: PatchyStatus,
  window: Parameters<typeof patchyLine>[1] = "signedIn",
  page = "",
) => patchyLine(status, window, "Priya Shah", signInPageOf(page));

describe("the connection in one line", () => {
  it("names who the app acts as only once its window is checked signed in as them", () => {
    expect(line(connected)).toEqual({ text: "Jordan Lee at Brightline", action: null, ok: true });
    expect(line(connected, "checking").ok).toBe(false);
    expect(line(connected, "signedOut")).toMatchObject({ action: "signInWindow" });
    expect(line(connected, "otherAccount").text).toBe(
      "This window is signed in to Patchy as Priya Shah, not Jordan Lee.",
    );
  });

  it("gives every way the connection is not working its way out", () => {
    expect(line({ ...base, state: "unavailable" }).action).toBeNull();
    expect(line({ ...base, state: "ended" })).toMatchObject({ action: "reconnect" });
    for (const kind of [
      "cancelled",
      "expired",
      "callbackFailed",
      "exchangeFailed",
      "offline",
    ] as const) {
      expect(line({ ...base, problem: { kind, message: null } }).action).toBe("signIn");
    }
    expect(line({ ...base, problem: { kind: "signedOutHere", message: null } }).text).toContain(
      "Your agents",
    );
    expect(line({ ...connected, problem: { kind: "agentAccessOff", message: "…" } }).text).toBe(
      "Agent access is off at Brightline. Ask an admin to turn it on.",
    );
    expect(line({ ...connected, problem: { kind: "offline", message: null } }).action).toBe(
      "retry",
    );
  });

  it("reads Patchy's own page while a sign-in waits on the person", () => {
    const waiting = { ...base, signingIn: true };
    expect(
      line(waiting, "signedOut", "Let Patchy Desktop use Brightline Studio’s patches as you?").text,
    ).toBe("Signing in…");
    expect(line(waiting, "signedOut", "Agent access is off at Brightline Studio").text).toBe(
      "Agent access is off at Brightline Studio. An admin can turn it on.",
    );
    expect(line(waiting, "signedOut", "Create your company").text).toBe(
      "You're not in a company on Patchy yet.",
    );
    expect(line(waiting, "signedOut", "Join Brightline Studio").text).toBe(
      "You're not in a company on Patchy yet.",
    );
    expect(line(waiting, "signedOut", "We’ve updated our terms").text).toBe(
      "Accept Patchy's updated terms to go on.",
    );
    expect(line(waiting, "signedOut", "Your account is deactivated").text).toContain("deactivated");
    expect(line(waiting, "signedOut", "This request has run out")).toMatchObject({
      action: "signIn",
    });
  });
});
