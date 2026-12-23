// The catalog already owns connection, resume and removal. Subscribe once per readable host and
// keep the host on every row, even when two machines have copies of the same workspace.
import {
  AuthOrchestrationReadScope,
  type AuthSessionState,
  sessionGrantsScope,
} from "@patchy-desktop/contracts/auth";
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import { sessionDeniesScope } from "@patchy-desktop/client-runtime/state/session";
import * as Option from "effect/Option";
import * as Equal from "effect/Equal";
import * as Atom from "effect/reactivity/Atom";
import type * as AsyncResult from "effect/reactivity/AsyncResult";

import { environmentQueryDataAtom } from "~/state/query";

export type Hosted<T> = T & { readonly environmentId: EnvironmentId };

export function createComputerLists(
  catalog: {
    readonly connectedEnvironmentIdsAtom: Atom.Atom<readonly EnvironmentId[]>;
    readonly environmentsAtom: Atom.Atom<
      readonly { readonly environmentId: EnvironmentId; readonly isEnabled: boolean }[]
    >;
  },
  sessionStateAtom: (
    id: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>,
) {
  const canRead = Atom.family((id: EnvironmentId) =>
    Atom.make((get) => {
      if (!get(catalog.connectedEnvironmentIdsAtom).includes(id)) return false;
      const session = get(sessionStateAtom(id));
      return (
        session._tag === "Success" && sessionGrantsScope(session.value, AuthOrchestrationReadScope)
      );
    }),
  );
  const readableComputers = Atom.make((get) =>
    get(catalog.connectedEnvironmentIdsAtom).filter((id) => get(canRead(id))),
  ).pipe(Atom.withEquality(Equal.equals));

  // Only navigation needs the last known names and thread IDs during a temporary disconnect.
  // Actionable lists (Today, proposals, etc.) always require a live response.
  function computerRows<Data, Error, Row>(
    query: (id: EnvironmentId) => Atom.Atom<AsyncResult.AsyncResult<Data, Error>>,
    rows: (data: Data) => ReadonlyArray<Row>,
    options?: { readonly keepOffline: boolean },
  ) {
    const local = Atom.family((environmentId: EnvironmentId) =>
      Atom.make((get): ReadonlyArray<Hosted<Row>> => {
        const readable = get(canRead(environmentId));
        if (
          !readable &&
          (!options?.keepOffline ||
            sessionDeniesScope(get(sessionStateAtom(environmentId)), AuthOrchestrationReadScope))
        ) {
          return [];
        }
        // On cold start an offline query can load the same host's saved index. Once connected,
        // wait for its read grant before making a request.
        if (readable || !get(catalog.connectedEnvironmentIdsAtom).includes(environmentId)) {
          const data = get(environmentQueryDataAtom(query(environmentId)));
          if (data !== null) return rows(data).map((row) => ({ ...row, environmentId }));
        }
        if (!options?.keepOffline) return [];
        return Option.getOrElse(get.self<ReadonlyArray<Hosted<Row>>>(), () => []);
      }),
    );
    return Atom.make((get): ReadonlyArray<Hosted<Row>> => {
      const ids = options?.keepOffline
        ? get(catalog.environmentsAtom)
            .filter((entry) => entry.isEnabled)
            .map((entry) => entry.environmentId)
        : get(readableComputers);
      return ids.flatMap((id) => get(local(id)));
    });
  }
  return { readableComputers, computerRows };
}
