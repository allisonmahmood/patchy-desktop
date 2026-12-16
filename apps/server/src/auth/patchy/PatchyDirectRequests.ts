import {
  connectDeviceVerificationCode,
  type AuthGrantScopes,
  type AuthPairingLink,
} from "@patchy-desktop/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { IssuedBootstrapCredential } from "../PairingGrantStore.ts";

export const PATCHY_DIRECT_SUBJECT = "patchy-direct";
// The session row indexes revocations by device key. The same key may also hold a
// manual or relay session, so only this index is namespaced. DPoP signs the real key.
export const directSessionKey = (thumbprint: string) => `${PATCHY_DIRECT_SUBJECT}:${thumbprint}`;

interface Request {
  readonly link: AuthPairingLink;
  readonly key: string;
  readonly credential: string;
  scopes?: AuthGrantScopes;
}

/** Only an exchanged session survives a restart. No waiting request confers lasting trust. */
export function makeDirectRequests(
  upsert: (link: AuthPairingLink) => Effect.Effect<void>,
  remove: (id: string) => Effect.Effect<void>,
) {
  const requests = new Map<string, Request>();
  const active = (now: DateTime.Utc) => {
    for (const [id, request] of requests) {
      if (DateTime.isGreaterThanOrEqualTo(now, request.link.expiresAt)) requests.delete(id);
    }
    return [...requests.values()];
  };
  const clear = Effect.fn("PatchyDirectRequests.clear")(function* () {
    const ids = [...requests.keys()];
    requests.clear();
    yield* Effect.forEach(ids, remove, { discard: true });
  });
  const issue = Effect.fn("PatchyDirectRequests.issue")(function* (
    issued: IssuedBootstrapCredential,
    key: string,
    createdAt: DateTime.Utc,
  ) {
    const { id, label, expiresAt } = issued;
    // A retry has a fresh Cloud proof. Supersede its old prompt and credential together.
    for (const request of active(createdAt)) {
      if (request.key === key && requests.delete(request.link.id)) yield* remove(request.link.id);
    }
    const link: AuthPairingLink = {
      id,
      subject: PATCHY_DIRECT_SUBJECT,
      scopes: [],
      createdAt,
      expiresAt,
      ...(label ? { label } : {}),
      directVerificationCode: connectDeviceVerificationCode(key),
    };
    const credential = `patchy:${issued.credential}`;
    requests.set(id, { link, key, credential });
    yield* upsert(link);
    return { ...issued, credential };
  });
  const approve = Effect.fn("PatchyDirectRequests.approve")(function* (
    id: string,
    scopes: AuthGrantScopes,
  ) {
    const now = yield* DateTime.now;
    const request = requests.get(id);
    if (
      !request ||
      request.scopes ||
      DateTime.isGreaterThanOrEqualTo(now, request.link.expiresAt) ||
      !scopes.length ||
      new Set(scopes).size !== scopes.length
    )
      return false;
    request.scopes = scopes;
    yield* remove(id);
    return true;
  });
  return {
    issue,
    approve,
    clear,
    list: (now: DateTime.Utc) => active(now).flatMap(({ link, scopes }) => (scopes ? [] : [link])),
    find: (credential: string, now: DateTime.Utc) =>
      active(now).find((request) => request.credential === credential),
    delete: (id: string) => requests.delete(id),
  };
}
