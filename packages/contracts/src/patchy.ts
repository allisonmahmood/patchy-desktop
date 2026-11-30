// Patchy prototype: the wire contract for the Patchy calls the UI makes, answered from the connection
// file and the app's own assistants and schedules (apps/server/src/patchy). The base's RPC group,
// method list, scopes and aggregates spread the lists below, so a new call here needs no new line
// in a base file.
import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { PATCHY_ASSISTANT_RPCS, PATCHY_ASSISTANT_WS_METHODS } from "./patchyAssistants.ts";
import { PATCHY_SCHEDULE_RPCS, PATCHY_SCHEDULE_WS_METHODS } from "./patchySchedules.ts";

export * from "./patchyAssistants.ts";
export * from "./patchySchedules.ts";

/**
 * The name every agent session sees Patchy MCP under. While connected, ours outranks a server of
 * that name stored in settings; a thread switches it like any other server.
 */
export const PATCHY_MCP_SERVER_NAME = "patchy";

/**
 * The apps door's tools on the app's own MCP server: find a tool in the apps a conversation may use,
 * read what one takes, call one. Patchy is the first app behind it; outside apps join later.
 */
export const PATCHY_APPS_TOOLS = {
  search: "apps_search",
  describe: "apps_describe",
  call: "apps_call",
} as const;

export const PATCHY_WS_METHODS = {
  patchyStatus: "patchy.status",
  patchyListPatches: "patchy.listPatches",
  ...PATCHY_ASSISTANT_WS_METHODS,
  ...PATCHY_SCHEDULE_WS_METHODS,
} as const;
export type PatchyWsMethod = (typeof PATCHY_WS_METHODS)[keyof typeof PATCHY_WS_METHODS];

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

/** Every Patchy call, for the base's RPC group. */
export const PATCHY_RPCS = [
  WsPatchyStatusRpc,
  WsPatchyListPatchesRpc,
  ...PATCHY_ASSISTANT_RPCS,
  ...PATCHY_SCHEDULE_RPCS,
] as const;

/** Addresses on the connected Patchy instance get the reduced Patchy header beside a chat. */
export function isPatchyAddress(url: string, instanceUrl: string | null): boolean {
  if (instanceUrl === null) return false;
  try {
    return new URL(url).origin === new URL(instanceUrl).origin;
  } catch {
    return false;
  }
}
