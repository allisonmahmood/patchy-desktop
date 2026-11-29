// Patchy prototype: the wire contract for the two Patchy calls the UI makes. The server answers
// them from the connection file it read at startup (apps/server/src/patchy).
import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";

/**
 * The name every agent session sees Patchy MCP under. Settings refuse a new server of that name
 * (apps/server/src/patchy/PatchySettings.ts), and ours outranks a stored one; a thread switches it
 * like any other server.
 */
export const PATCHY_MCP_SERVER_NAME = "patchy";

export const PATCHY_WS_METHODS = {
  patchyStatus: "patchy.status",
  patchyListPatches: "patchy.listPatches",
} as const;

/** Whether this app is connected to Patchy, as whom, and where its pages live. */
export const PatchyStatus = Schema.Struct({
  connected: Schema.Boolean,
  person: Schema.NullOr(Schema.String),
  email: Schema.NullOr(Schema.String),
  company: Schema.NullOr(Schema.String),
  instanceUrl: Schema.NullOr(Schema.String),
  homeUrl: Schema.NullOr(Schema.String),
  /** Where a browser profile signs in: a dev sign-in link locally, the portal's Home otherwise. */
  signInUrl: Schema.NullOr(Schema.String),
  /** Where patches' repos live on this machine, one folder each. */
  projectsFolder: Schema.NullOr(Schema.String),
});
export type PatchyStatus = typeof PatchyStatus.Type;

export const PatchyPatch = Schema.Struct({
  id: Schema.String,
  /** The patch's slug, as in its address. */
  name: Schema.String,
  /** A readable name for the sidebar. */
  title: Schema.String,
  address: Schema.String,
  tier: Schema.Number,
  description: Schema.String,
  owner: Schema.String,
});
export type PatchyPatch = typeof PatchyPatch.Type;

export const PatchyListPatchesInput = Schema.Struct({
  /** Skip the short cache and ask Patchy again. */
  refresh: Schema.optionalKey(Schema.Boolean),
});
export type PatchyListPatchesInput = typeof PatchyListPatchesInput.Type;

export const PatchyPatchList = Schema.Struct({
  patches: Schema.Array(PatchyPatch),
  /** Why the list could not be read; the last good list is kept beside it when there is one. */
  error: Schema.NullOr(Schema.String),
});
export type PatchyPatchList = typeof PatchyPatchList.Type;

export const WsPatchyStatusRpc = Rpc.make(PATCHY_WS_METHODS.patchyStatus, {
  payload: Schema.Struct({}),
  success: PatchyStatus,
  error: EnvironmentAuthorizationError,
});

export const WsPatchyListPatchesRpc = Rpc.make(PATCHY_WS_METHODS.patchyListPatches, {
  payload: PatchyListPatchesInput,
  success: PatchyPatchList,
  error: EnvironmentAuthorizationError,
});

/** Addresses on the connected Patchy instance get the reduced Patchy header beside a chat. */
export function isPatchyAddress(url: string, instanceUrl: string | null): boolean {
  if (instanceUrl === null) return false;
  try {
    return new URL(url).origin === new URL(instanceUrl).origin;
  } catch {
    return false;
  }
}
