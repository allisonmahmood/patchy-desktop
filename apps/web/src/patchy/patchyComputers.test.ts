import type { AuthSessionState } from "@patchy-desktop/contracts/auth";
import { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import { createComputerLists } from "@patchy-desktop/client-runtime/patchy/computers";

const air = EnvironmentId.make("air");
const mini = EnvironmentId.make("mini");
const session = (read: boolean) =>
  AsyncResult.success<AuthSessionState>({
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "test",
    },
    scopes: read ? ["orchestration:read"] : [],
  });

it("keeps identical IDs separate and keeps disconnected work out of actionable lists", () => {
  const registry = AtomRegistry.make();
  const catalog = {
    environmentsAtom: Atom.make<readonly { environmentId: EnvironmentId; isEnabled: boolean }[]>(
      [],
    ),
    connectedEnvironmentIdsAtom: Atom.make<readonly EnvironmentId[]>([]),
  };
  const sessions = Atom.family((_id: EnvironmentId) =>
    Atom.make<AsyncResult.AsyncResult<AuthSessionState>>(AsyncResult.initial()),
  );
  const { computerRows } = createComputerLists(catalog, sessions);
  const data = Atom.family((_id: EnvironmentId) =>
    Atom.make<AsyncResult.AsyncResult<{ id: string }[]>>(AsyncResult.success([{ id: "same" }])),
  );
  const live = computerRows(data, (rows) => rows);
  const sidebar = computerRows(data, (rows) => rows, { keepOffline: true });
  const computers = [air, mini].map((environmentId) => ({ environmentId, isEnabled: true }));
  registry.set(catalog.environmentsAtom, computers);
  // Restart with only the local machine available, but a saved index on disk for both.
  registry.set(catalog.connectedEnvironmentIdsAtom, [air]);
  registry.set(sessions(air), session(true));
  const stop = registry.mount(sidebar);
  const local = { id: "same", environmentId: air };
  const remote = { id: "same", environmentId: mini };
  expect(registry.get(live)).toEqual([local]);
  expect(registry.get(sidebar)).toEqual([local, remote]);
  registry.set(catalog.connectedEnvironmentIdsAtom, [air, mini]);
  registry.set(sessions(mini), session(true));
  expect(registry.get(live)).toEqual([local, remote]);
  expect(registry.get(sidebar)).toEqual([local, remote]);

  // A socket can lose its response before the catalog reports disconnection.
  registry.set(data(mini), AsyncResult.initial());
  registry.set(catalog.connectedEnvironmentIdsAtom, [air]);
  expect(registry.get(live)).toEqual([local]);
  expect(registry.get(sidebar)).toEqual([local, remote]);

  registry.set(catalog.connectedEnvironmentIdsAtom, [air, mini]);
  registry.set(data(mini), AsyncResult.success([{ id: "restored" }]));
  expect(registry.get(live)).toEqual([local, { id: "restored", environmentId: mini }]);
  expect(registry.get(sidebar)).toEqual(registry.get(live));
  registry.set(sessions(mini), session(false));
  expect(registry.get(sidebar)).toEqual([local]);
  expect(registry.get(live)).toEqual([local]);
  registry.set(catalog.connectedEnvironmentIdsAtom, []);
  registry.set(catalog.environmentsAtom, []);
  expect(registry.get(sidebar)).toEqual([]);
  stop();
  registry.dispose();
});
