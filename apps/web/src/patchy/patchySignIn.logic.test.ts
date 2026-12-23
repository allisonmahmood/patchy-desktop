import type { PatchyStatus } from "@patchy-desktop/contracts/patchy";
import { describe, expect, it } from "vite-plus/test";

import { watchRemoteAttempt } from "./patchyRemoteSignIn";
import {
  buildingLine,
  computerStepMayOpen,
  type HomePage,
  newPatchView,
  patchyLine,
  type PatchyWindow,
  signOutUnfinished,
  windowCheckOf,
  windowHandoff,
  windowHasSession,
  windowLogoutStep,
} from "./patchySignIn.logic";

const base: PatchyStatus = {
  connected: false,
  state: "signedOut",
  signingIn: false,
  browserSignIn: false,
  problem: null,
  generation: 0,
  windowLogout: null,
  building: { state: "off", approval: null, account: null, stopped: null },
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
const logout1 = { origin: "https://cloud.patchyhq.com", id: "logout-1" };
const signedIn: PatchyWindow = {
  signIn: "signedIn",
  name: "Jordan Lee",
  logout: null,
  browserWait: false,
  handoff: "none",
};
const line = (status: PatchyStatus, window: Partial<PatchyWindow> = {}) =>
  patchyLine(status, { ...signedIn, ...window });

describe("a paired host owns its sign-in", () => {
  it("uses the host's account independently of any local browser session", () => {
    expect(patchyLine(connected, null)).toEqual({
      text: "Jordan Lee at Brightline",
      action: null,
      ok: true,
    });
    expect(patchyLine(base, null).action).toBe("signIn");
    expect(patchyLine({ ...base, windowLogout: logout1 }, null)).toMatchObject({
      text: "Open Patchy Desktop on this computer to finish signing out.",
      action: null,
    });
  });

  it("waits through an earlier status and closes a cancelled, completed or replaced callback", () => {
    const ended = watchRemoteAttempt(3, base.generation);
    expect(ended({ ...base, signInAttempt: 2 })).toBe(false);
    expect(ended({ ...base, signingIn: true, signInAttempt: 3 })).toBe(false);
    expect(ended({ ...base, signInAttempt: 0 })).toBe(true);
    expect(ended({ ...base, signingIn: true, signInAttempt: 4 })).toBe(true);
    expect(ended({ ...base, signInAttempt: 3 })).toBe(true);
    expect(ended({ ...connected, signInAttempt: 3 })).toBe(true);
    // The host can finish while the browser is still starting.
    expect(watchRemoteAttempt(3, 0)({ ...base, signInAttempt: 3 })).toBe(true);
  });
});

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
    expect(line({ ...base, windowLogout: logout1 }, { logout: null }).text).toBe("Signing out…");
    // Never only Try again: finishing it here always works, and says Patchy couldn't confirm it.
    expect(line({ ...base, windowLogout: logout1 }, { logout: "failed" })).toMatchObject({
      action: "retryWindowLogout",
      secondary: "finishWindowLogoutHere",
    });
    expect(line({ ...base, problem: { kind: "signedOutLocally", message: null } })).toMatchObject({
      text: "Signed out in this app. Patchy couldn't confirm it, so its own session or this computer's login may stay open until it ends.",
      action: "signIn",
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
    expect(signOutUnfinished({ ...base, windowLogout: logout1 }, signedIn)).toBe(true);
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

describe("a sign-out's window logout, as each window follows the server's", () => {
  const pending = { origin: "http://old-instance.localhost:4100", id: "logout-7" };

  it("runs it against the origin it belongs to, whatever instance is set up now", () => {
    expect(windowLogoutStep(pending, { id: null, outcome: null })).toEqual({
      kind: "start",
      url: "http://old-instance.localhost:4100/",
      id: "logout-7",
    });
  });

  it("tells the server once done, on every look until the server lets go of that id", () => {
    expect(windowLogoutStep(pending, { id: "logout-7", outcome: "done" })).toEqual({
      kind: "acknowledge",
      id: "logout-7",
      confirmed: true,
    });
    // Finished here (Sign out here) is told, and retried, the same way, unconfirmed.
    expect(windowLogoutStep(pending, { id: "logout-7", outcome: "local" })).toEqual({
      kind: "acknowledge",
      id: "logout-7",
      confirmed: false,
    });
    // A lost acknowledgement: the server still has it, so the next look asks again.
    expect(windowLogoutStep(pending, { id: "logout-7", outcome: "done" }).kind).toBe("acknowledge");
    // A failure waits for a person (Try again, or Sign out here).
    expect(windowLogoutStep(pending, { id: "logout-7", outcome: "failed" }).kind).toBe("none");
  });

  it("drops a window's own state once the server has, as when another window finished it", () => {
    expect(windowLogoutStep(null, { id: "logout-7", outcome: "failed" })).toEqual({
      kind: "clear",
    });
    expect(windowLogoutStep(null, { id: null, outcome: null }).kind).toBe("none");
    // A newer sign-out's logout replaces an older one's state.
    expect(
      windowLogoutStep({ ...pending, id: "logout-8" }, { id: "logout-7", outcome: "failed" }),
    ).toMatchObject({ kind: "start", id: "logout-8" });
  });
});

describe("building, in one line", () => {
  const building = (part: Partial<PatchyStatus["building"]>): PatchyStatus => ({
    ...connected,
    building: { state: "ready", approval: null, account: null, stopped: null, ...part },
  });
  const jordan = { name: "Jordan Lee", email: "jordan@brightline.studio" };

  it("says who this computer builds as, and a different person with Sign out", () => {
    expect(buildingLine(building({ account: jordan }))).toMatchObject({
      text: "Builds as Jordan Lee (jordan@brightline.studio).",
      ok: true,
    });
    expect(buildingLine(building({ account: { ...jordan, name: "  jordan  lee" } }))?.ok).toBe(
      true,
    );
    expect(
      buildingLine(building({ account: { name: "Priya Shah", email: "priya@brightline.studio" } })),
    ).toMatchObject({
      text: "This computer builds as Priya Shah, not Jordan Lee.",
      action: "signOut",
    });
  });

  it("gives every state short of ready its way out", () => {
    const approval = {
      userCode: "ABCD-EFGH",
      verificationUrl: "https://cloud.example/login/device",
    };
    expect(buildingLine(building({ state: "settingUp", approval }))).toMatchObject({
      text: "Confirm this computer in Patchy: the code is ABCD-EFGH.",
      action: "finishSetup",
    });
    expect(buildingLine(building({ state: "settingUp" }))?.action).toBeNull();
    expect(buildingLine(building({ state: "notSetUp" }))?.action).toBe("finishSetup");
    expect(buildingLine(building({ state: "notSetUp", stopped: "denied" }))).toMatchObject({
      text: "Patchy didn't add this computer.",
      action: "finishSetup",
    });
    expect(buildingLine(building({ state: "expired" }))?.action).toBe("reconnectBuilding");
    expect(buildingLine(building({ state: "failed", stopped: "cli" }))?.action).toBe(
      "retryBuilding",
    );
    expect(buildingLine(building({ state: "offline" }))?.action).toBe("retryBuilding");
    // Not signed in: building has nothing to say.
    expect(buildingLine({ ...base, building: { ...base.building, state: "off" } })).toBeNull();
  });
});

describe("New patch, checking building as it opens", () => {
  const of = (state: PatchyStatus["building"]["state"]): PatchyStatus["building"] => ({
    state,
    approval: null,
    account: null,
    stopped: null,
  });

  it("says it is checking until Patchy answers, then lets a newer push replace the answer", () => {
    expect(newPatchView(undefined, of("ready"))).toBe("checking");
    // Asked while the CLI was installing; the push that it's ready came after.
    const installing = { building: of("settingUp"), beside: "settingUp" } as const;
    expect(newPatchView(installing, of("settingUp"))).toEqual(of("settingUp"));
    expect(newPatchView(installing, of("ready"))).toBe("form");
    // Patchy refused the login before its push arrived: Reconnect, never the form.
    expect(newPatchView({ building: of("expired"), beside: "ready" }, of("ready"))).toEqual(
      of("expired"),
    );
  });

  it("never opens the form when the check itself failed", () => {
    expect(newPatchView({ building: null, beside: "ready" }, of("ready"))).toBe("failed");
  });
});

describe("a sign-in through the person's own browser", () => {
  it("waits on the browser with a way to open it again and a way to stop", () => {
    expect(line({ ...base, signingIn: true }, { browserWait: true })).toEqual({
      text: "Sign-in continues in your browser.",
      action: "openBrowserAgain",
      secondary: "cancelSignIn",
      ok: false,
    });
  });

  it("counts the window signed in only once its own check says so, for this connection", () => {
    const settled = { generation: 2, phase: "settled" } as const;
    expect(windowHandoff(settled, 2, "signedIn")).toBe("done");
    for (const signIn of ["signedOut", "otherAccount", "unknown"] as const) {
      expect(windowHandoff(settled, 2, signIn)).toBe("failed");
    }
    // Opened but not checked yet, or still being taken or opened: nothing to say yet.
    expect(windowHandoff(settled, 2, "checking")).toBe("busy");
    expect(windowHandoff({ generation: 2, phase: "taking" }, 2, "signedIn")).toBe("busy");
    expect(windowHandoff({ generation: 2, phase: "redeeming" }, 2, "signedIn")).toBe("busy");
    // Once it signed the window in it is over: a session ending later is no failure of its own.
    const confirmed = { generation: 2, phase: "confirmed" } as const;
    expect(windowHandoff(confirmed, 2, "signedIn")).toBe("done");
    expect(windowHandoff(confirmed, 2, "checking")).toBe("done");
    expect(windowHandoff(confirmed, 2, "signedOut")).toBe("none");
    // Another connection's, or none at all.
    expect(windowHandoff(settled, 3, "signedOut")).toBe("none");
    expect(windowHandoff({ generation: null, phase: null }, 2, "signedOut")).toBe("none");
  });

  it("offers one more sign-in in the app when the window wasn't signed in, still connected", () => {
    expect(line(connected, { signIn: "signedOut", handoff: "failed" })).toEqual({
      text: "Connected. Tools in this app need one more sign-in.",
      action: "signInWindow",
      ok: false,
    });
    // Signed in as someone else: the window alone signs out first, then the same.
    expect(
      line(connected, { signIn: "otherAccount", name: "Priya Shah", handoff: "failed" }),
    ).toEqual({
      text: "This window is signed in to Patchy as Priya Shah, not Jordan Lee.",
      action: "signOutWindow",
      ok: false,
    });
    expect(line(connected, { handoff: "done" }).ok).toBe(true);
  });

  it("adds this computer in the app only once the window is signed in as the person", () => {
    expect(computerStepMayOpen("done", false, true)).toBe(true);
    expect(computerStepMayOpen("busy", true, false)).toBe(false);
    // Signed in as someone else in the one more sign-in: approving would add the computer as them.
    expect(computerStepMayOpen("failed", false, false)).toBe(false);
    expect(computerStepMayOpen("failed", true, false)).toBe(true);
    // A sign-in that never went through the browser keeps its own way.
    expect(computerStepMayOpen("none", false, false)).toBe(true);
    expect(computerStepMayOpen("none", false, true)).toBe(false);
  });

  it("signs a window whose session ended in again through the browser, where Patchy offers it", () => {
    expect(line({ ...connected, browserSignIn: true }, { signIn: "signedOut" })).toMatchObject({
      text: "This window is signed out of Patchy.",
      action: "signIn",
    });
    expect(line(connected, { signIn: "signedOut" })).toMatchObject({ action: "signInWindow" });
    // Outside a browser sign-in's own failure, someone else in the window is a whole sign-out.
    expect(line(connected, { signIn: "otherAccount", name: "Priya Shah" }).action).toBe("signOut");
  });
});
