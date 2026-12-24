// The catalog already owns connection, resume and removal. Subscribe once per readable host and
// keep the host on every row, even when two machines have copies of the same workspace.
// The web client and the iPad app each call this once with their own connection atoms.
import {
  AuthOrchestrationReadScope,
  type AuthSessionState,
  sessionGrantsScope,
} from "@patchy-desktop/contracts/auth";
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import { sessionDeniesScope } from "../state/session.ts";
import * as Option from "effect/Option";
import * as Equal from "effect/Equal";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";

export type Hosted<T> = T & { readonly environmentId: EnvironmentId };

const queryData = new WeakMap<object, Atom.Atom<unknown>>();

/** A query's data compared by value, so a refetch that brings the same rows back changes nothing. */
function queryDataAtom<A, E>(query: Atom.Atom<AsyncResult.AsyncResult<A, E>>): Atom.Atom<A | null> {
  const known = queryData.get(query) as Atom.Atom<A | null> | undefined;
  if (known !== undefined) return known;
  const atom = Atom.map(query, (result): A | null =>
    AsyncResult.getOrElse(result, () => null),
  ).pipe(Atom.withEquality<A | null>(Equal.equals));
  queryData.set(query, atom);
  return atom;
}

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
          const data = get(queryDataAtom(query(environmentId)));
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
