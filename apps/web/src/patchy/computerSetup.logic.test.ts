import { EnvironmentId, type PatchyDirectory, ThreadId } from "@patchy-desktop/contracts";
import { expect, it } from "vite-plus/test";

import {
  automaticConnection,
  computerList,
  initialWorkComputer,
  setupAction,
  sidebarRows,
} from "./computerSetup.logic";

const air = EnvironmentId.make("air");
const thinkpad = EnvironmentId.make("thinkpad");
const mini = EnvironmentId.make("mini");
const local = { environmentId: air, label: "MacBook Air" };
const fermy = { id: "fermy", name: "Fermy" };
const main = { environmentId: thinkpad, assistantId: fermy.id };
const directory: PatchyDirectory = {
  userId: "user",
  companyId: "company",
  primary: main,
  hosts: [
    { environmentId: mini, label: "Mac mini", url: null, assistants: [] },
    {
      environmentId: thinkpad,
      label: "ThinkPad",
      url: "https://thinkpad.home.ts.net",
      assistants: [fermy],
    },
  ],
};
const cached = {
  ...fermy,
  environmentId: thinkpad,
  archivedAt: null,
  isDefault: true,
  threadId: ThreadId.make("thread"),
};

it("shows a disconnected main, an unpublished paired computer and local exactly once", () => {
  const other = { environmentId: EnvironmentId.make("other"), label: "Other" };
  const rows = computerList(
    directory,
    local,
    [local, other, { environmentId: mini, label: "Studio" }],
    [],
  );
  expect(rows.map((row) => row.label)).toEqual(["ThinkPad", "Studio", "Other", "MacBook Air"]);
  expect(rows[0]).toMatchObject({ names: ["Fermy"], paired: false });
  expect(rows[1]).toMatchObject({ paired: true, url: null });
  expect(rows[2]).toMatchObject({ paired: true, published: false });
  expect(computerList(null, local, [other], []).map((r) => r.environmentId)).toEqual([
    other.environmentId,
    air,
  ]);
});

it("only requests an unpaired main with a route, never a fallback or this computer", () => {
  const rows = computerList(directory, local, [], []);
  expect(automaticConnection(rows, main)).toBe(thinkpad);
  expect(automaticConnection(rows, null)).toBeNull();
  expect(automaticConnection(rows, { ...main, environmentId: mini })).toBeNull();
  expect(automaticConnection(rows, { ...main, environmentId: air })).toBeNull();
  const saved = computerList(directory, local, [{ environmentId: thinkpad, label: "Work" }], []);
  expect(automaticConnection(saved, main)).toBeNull();
});

it("chooses work only on first run, after a usable connection, respecting an explicit local choice", () => {
  const fresh = { onboardingCompletedAt: null };
  expect(initialWorkComputer(fresh, [], main)).toBeNull();
  expect(initialWorkComputer(fresh, [mini, thinkpad], main)).toBe(thinkpad);
  expect(initialWorkComputer(fresh, [mini], main)).toBeNull();
  expect(initialWorkComputer(fresh, [mini], null)).toBeNull();
  expect(initialWorkComputer(fresh, [mini], main, mini)).toBe(mini);
  expect(initialWorkComputer(fresh, [mini], main, thinkpad)).toBeNull();
  expect(initialWorkComputer(fresh, [mini, thinkpad], null)).toBeNull();
  expect(initialWorkComputer({ ...fresh, patchyWorkComputer: null }, [thinkpad], main)).toBeNull();
  expect(initialWorkComputer({ ...fresh, patchyWorkComputer: mini }, [thinkpad], main)).toBeNull();
  expect(initialWorkComputer({ onboardingCompletedAt: "yesterday" }, [thinkpad], main)).toBeNull();
});

it("replaces the offline main with the actual thread and keeps same-ID assistants on other hosts", () => {
  const meetings = { ...cached, name: "Meetings", environmentId: air };
  expect(sidebarRows([meetings], directory)).toEqual([
    expect.objectContaining({ environmentId: thinkpad, name: "Fermy", threadId: null }),
    meetings,
  ]);
  expect(sidebarRows([meetings, cached], directory)).toEqual([cached, meetings]);
  expect(sidebarRows([meetings, { ...cached, archivedAt: "yesterday" }], directory)).toEqual([
    meetings,
  ]);
  expect(sidebarRows([meetings], null)).toEqual([meetings]);
});

it("distinguishes a new account from missing, stale or unavailable discovery", () => {
  const empty = { ...directory, hosts: [], primary: null };
  expect(setupAction("ready", empty, false)).toBe("create");
  expect(setupAction("ready", empty, true)).toBe("local");
  expect(setupAction("ready", directory, false)).toBe("local");
  expect(setupAction("ready", null, false)).toBe("local");
  for (const state of ["loading", "offline", "reconnect", "unsupported"] as const) {
    expect(setupAction(state, empty, false)).toBe("local");
  }
});
