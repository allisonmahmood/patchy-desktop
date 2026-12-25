// Patchy prototype: the wire contract for the Patchy calls the UI makes (apps/server/src/patchy
// answers them). The base's RPC group, method list, scopes and aggregates spread the lists below, so
// a new call here needs no new line in a base file.
import { CONNECTION_TOOL_METHODS, CONNECTION_TOOL_RPCS } from "./patchyConnectionTools.ts";
export * from "./patchyConnectionTools.ts";
import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { PATCHY_ASSISTANT_RPCS, PATCHY_ASSISTANT_WS_METHODS } from "./patchyAssistants.ts";
import { PATCHY_PROPOSAL_RPCS, PATCHY_PROPOSAL_WS_METHODS } from "./patchyProposals.ts";
import { PATCHY_SCHEDULE_RPCS, PATCHY_SCHEDULE_WS_METHODS } from "./patchySchedules.ts";

export * from "./patchyAssistants.ts";
export * from "./patchyProposals.ts";
export * from "./patchySchedules.ts";
export * from "./patchySignIn.ts";

/**
 * The name every agent session sees Patchy MCP under. While connected, ours outranks a server of
 * that name stored in settings; a thread switches it like any other server.
 */
export const PATCHY_MCP_SERVER_NAME = "patchy";

/**
 * Patchy MCP's two tools for what a company knows, listed only while the company's Brain is on: one
 * looks things up, the other keeps them right, without asking the person.
 */
export const PATCHY_KNOWLEDGE_TOOLS = [
  "search_company_knowledge",
  "save_company_knowledge",
] as const;

/** Every tool Patchy MCP itself has. */
export const PATCHY_TOOLS = [
  "find_patches",
  "open_patch",
  "read_patch",
  "change_patch",
  "tell_patchy",
  ...PATCHY_KNOWLEDGE_TOOLS,
] as const;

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
  patchySubscribeStatus: "patchy.subscribeStatus",
  patchyListPatches: "patchy.listPatches",
  patchySignIn: "patchy.signIn",
  patchyCancelSignIn: "patchy.cancelSignIn",
  patchyTakeWindowSignIn: "patchy.takeWindowSignIn",
  patchySignOut: "patchy.signOut",
  patchyWindowLoggedOut: "patchy.windowLoggedOut",
  patchySetUpBuilding: "patchy.setUpBuilding",
  patchyCancelBuildingSetup: "patchy.cancelBuildingSetup",
  patchyRecheckBuilding: "patchy.recheckBuilding",
  ...CONNECTION_TOOL_METHODS,
  ...PATCHY_ASSISTANT_WS_METHODS,
  ...PATCHY_SCHEDULE_WS_METHODS,
  ...PATCHY_PROPOSAL_WS_METHODS,
} as const;
export type PatchyWsMethod = (typeof PATCHY_WS_METHODS)[keyof typeof PATCHY_WS_METHODS];

/**
 * Where the app's Patchy connection stands: `unavailable` (sign-in isn't set up in this build or
 * launch), `signedOut`, `connected`, or `ended` (Patchy ended the connection; Reconnect signs in
 * again). A test connection file reads as `connected` until Patchy refuses its token.
 */
export const PatchyConnectionState = Schema.Literals([
  "unavailable",
  "signedOut",
  "connected",
  "ended",
]);
export type PatchyConnectionState = typeof PatchyConnectionState.Type;

/**
 * Something the person should know, worded by the client: a sign-in that didn't finish, Patchy
 * unreachable, agent access off (`message`: the admins Patchy names), signed out here while Patchy
 * still lists the connection, or a sign-out whose saved pair could still load.
 */
export const PatchyProblemKind = Schema.Literals([
  "cancelled",
  "expired",
  "callbackFailed",
  "exchangeFailed",
  "offline",
  "agentAccessOff",
  "signedOutHere",
  "signOutIncomplete",
  "signedOutLocally",
]);
export type PatchyProblemKind = typeof PatchyProblemKind.Type;

export const PatchyProblem = Schema.Struct({
  kind: PatchyProblemKind,
  message: Schema.NullOr(Schema.String),
});
export type PatchyProblem = typeof PatchyProblem.Type;

/**
 * Building from the app: `off` while not signed in; this computer not added yet (`notSetUp`, with
 * why a setup stopped); `settingUp` (the CLI being fetched, or this computer waiting on approval);
 * `ready`; this computer's login ran out (`expired`); the CLI couldn't be fetched or didn't check out
 * (`failed`); `offline`.
 */
export const PatchyBuildingState = Schema.Literals([
  "off",
  "notSetUp",
  "settingUp",
  "ready",
  "expired",
  "failed",
  "offline",
]);

export const PatchyBuilding = Schema.Struct({
  state: PatchyBuildingState,
  /** While this computer waits on approval: the code Patchy's page shows, and that page. */
  approval: Schema.NullOr(
    Schema.Struct({ userCode: Schema.String, verificationUrl: Schema.String }),
  ),
  /** Who this computer's login acts as, once Patchy said. */
  account: Schema.NullOr(Schema.Struct({ name: Schema.String, email: Schema.String })),
  /** Why the last setup stopped: refused, ran out, its answer lost, or the CLI didn't check out. */
  stopped: Schema.NullOr(Schema.Literals(["denied", "expired", "lost", "cli"])),
});
export type PatchyBuilding = typeof PatchyBuilding.Type;

/** Whether this app is connected to Patchy, as whom, and where its pages live. */
export const PatchyStatus = Schema.Struct({
  /** True exactly while `state` is `connected`. */
  connected: Schema.Boolean,
  state: PatchyConnectionState,
  /** True while a sign-in waits for the person to finish it, in the Patchy view or their browser. */
  signingIn: Schema.Boolean,
  /** The latest attempt, even after it ends, so its client can close its temporary callback tunnel. */
  signInAttempt: Schema.optionalKey(Schema.Number),
  /** A standalone host cannot replace a sign-in protected by the desktop app's OS key. */
  requiresDesktop: Schema.optionalKey(Schema.Literal(true)),
  /**
   * Whether this instance hands this app's window a sign-in at the code exchange, so Sign in goes
   * through the person's own browser (known from the last discovery; false while unknown).
   */
  browserSignIn: Schema.Boolean,
  problem: Schema.NullOr(PatchyProblem),
  /** Moves on every sign-in, sign-out and ending, so a client can drop what it cached. */
  generation: Schema.Number,
  /**
   * A sign-out's logout of the app's own window still to finish (kept with the server, so it
   * survives a quit): the Patchy origin it belongs to, where the client finishes it, and its id. A
   * new sign-in waits for it.
   */
  windowLogout: Schema.NullOr(Schema.Struct({ origin: Schema.String, id: Schema.String })),
  /** Whether the app can build and publish patches (its own `patchy` command, this computer added). */
  building: PatchyBuilding,
  /** The person and company the connection itself reports, once it has. */
  person: Schema.NullOr(Schema.String),
  email: Schema.NullOr(Schema.String),
  company: Schema.NullOr(Schema.String),
  instanceUrl: Schema.NullOr(Schema.String),
  homeUrl: Schema.NullOr(Schema.String),
  /**
   * Where a browser profile signs in: a test file's dev sign-in link, else the address Patchy's door
   * advertises (`x-patchy-sign-in-url`), else Home, which shows that door.
   */
  signInUrl: Schema.NullOr(Schema.String),
  /** Where patches' repos live on this machine, one folder each. */
  projectsFolder: Schema.NullOr(Schema.String),
});
export type PatchyStatus = typeof PatchyStatus.Type;

/** Why a sign-in couldn't start: not available here, or the local callback couldn't listen. */
export class PatchySignInError extends Schema.TaggedError<PatchySignInError>()(
  "PatchySignInError",
  { message: Schema.String },
) {}

export const PatchySignInStarted = Schema.Struct({
  /** Patchy's consent page for this app, opened where `route` says. */
  authorizeUrl: Schema.String,
  /**
   * `browser`: the person's own browser, and the window is signed in from the code exchange
   * (patchy.takeWindowSignIn); `embedded`: a top-level page in the app's embedded Patchy view.
   */
  route: Schema.Literals(["embedded", "browser"]),
  /** Where Patchy sends the answer: the view closes once it navigates here. */
  callbackUrl: Schema.String,
  /** This attempt's id: closing its view cancels this attempt only, never a newer one. */
  attempt: Schema.Number,
});
export type PatchySignInStarted = typeof PatchySignInStarted.Type;

// Cloud sends the drawing, never markup, a URL or a reference to a second catalog.
const iconPath = Schema.String.check(
  Schema.isMaxLength(1024),
  Schema.isPattern(/^[Mm] *[+-]?\.?[0-9][MmZzLlHhVvCcSsQqTtAaEe0-9 ,.+-]*$/),
);
export const PatchyPatchIcon = Schema.Struct({
  background: Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/)),
  path: iconPath,
  cutout: Schema.optionalKey(iconPath),
});

export const PatchyPatch = Schema.Struct({
  /** A stable key: the patch's address from Patchy MCP, or its id from the test file's CLI. */
  id: Schema.String,
  /** The patch's slug, as in its address. */
  name: Schema.String,
  /** A readable name for the sidebar. */
  title: Schema.String,
  address: Schema.String,
  /** From Patchy MCP, 2 when the patch has tools for agents and 1 otherwise. */
  tier: Schema.Number,
  description: Schema.String,
  owner: Schema.String,
  icon: Schema.optionalKey(PatchyPatchIcon),
  canEditIcon: Schema.optionalKey(Schema.Boolean),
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
  /** The connection generation it was read as: shown only while the status has the same one. */
  generation: Schema.Number,
});
export type PatchyPatchList = typeof PatchyPatchList.Type;

/** The status now, then again whenever it changes. */
export const WsPatchySubscribeStatusRpc = Rpc.make(PATCHY_WS_METHODS.patchySubscribeStatus, {
  payload: Schema.Struct({}),
  success: PatchyStatus,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export const WsPatchyListPatchesRpc = Rpc.make(PATCHY_WS_METHODS.patchyListPatches, {
  payload: PatchyListPatchesInput,
  success: PatchyPatchList,
  error: EnvironmentAuthorizationError,
});

export const WsPatchySignInRpc = Rpc.make(PATCHY_WS_METHODS.patchySignIn, {
  /** A controller is signing in another host, without a window to sign in on that host. */
  payload: Schema.Struct({ remote: Schema.optionalKey(Schema.Boolean) }),
  success: PatchySignInStarted,
  error: Schema.Union([PatchySignInError, EnvironmentAuthorizationError]),
});

export const WsPatchyCancelSignInRpc = Rpc.make(PATCHY_WS_METHODS.patchyCancelSignIn, {
  payload: Schema.Struct({ attempt: Schema.Number }),
  success: Schema.Struct({}),
  error: EnvironmentAuthorizationError,
});

/**
 * The window's sign-in from attempt `attempt`'s code exchange, handed over once and then forgotten
 * here: a one-use address the client opens unseen on the shared profile, or null (none came, it
 * was taken, the attempt isn't the one that connected, or its minute ran out). A credential: never
 * logged, stored or shown.
 */
export const WsPatchyTakeWindowSignInRpc = Rpc.make(PATCHY_WS_METHODS.patchyTakeWindowSignIn, {
  payload: Schema.Struct({ attempt: Schema.Number }),
  success: Schema.Struct({ url: Schema.NullOr(Schema.String) }),
  error: EnvironmentAuthorizationError,
});

/**
 * Drops the connection here; `cleaned` once its saved pair can no longer load. Then the client ends
 * the browser session, which clears Patchy's cookies.
 */
export const WsPatchySignOutRpc = Rpc.make(PATCHY_WS_METHODS.patchySignOut, {
  payload: Schema.Struct({}),
  success: Schema.Struct({ cleaned: Schema.Boolean }),
  error: EnvironmentAuthorizationError,
});

/**
 * The window's logout `id` after a sign-out finished: confirmed by Patchy, or finished here only
 * (its cookies cleared in the app's profile). A new sign-in may start; an older id changes nothing.
 */
export const WsPatchyWindowLoggedOutRpc = Rpc.make(PATCHY_WS_METHODS.patchyWindowLoggedOut, {
  payload: Schema.Struct({ id: Schema.String, confirmed: Schema.Boolean }),
  success: Schema.Struct({}),
  error: EnvironmentAuthorizationError,
});

/** Sets building up as far as it can (Finish setting up, Reconnect, Try again); the status follows. */
export const WsPatchySetUpBuildingRpc = Rpc.make(PATCHY_WS_METHODS.patchySetUpBuilding, {
  payload: Schema.Struct({}),
  success: Schema.Struct({}),
  error: EnvironmentAuthorizationError,
});

/** Stops adding this computer part-way; using tools goes on, building says Finish setting up. */
export const WsPatchyCancelBuildingSetupRpc = Rpc.make(
  PATCHY_WS_METHODS.patchyCancelBuildingSetup,
  {
    payload: Schema.Struct({}),
    success: Schema.Struct({}),
    error: EnvironmentAuthorizationError,
  },
);

/** New patch opening: asks Patchy whether this computer's login still works; building as it stands. */
export const WsPatchyRecheckBuildingRpc = Rpc.make(PATCHY_WS_METHODS.patchyRecheckBuilding, {
  payload: Schema.Struct({}),
  success: PatchyBuilding,
  error: EnvironmentAuthorizationError,
});

/** Every Patchy call, for the base's RPC group. */
export const PATCHY_RPCS = [
  WsPatchySubscribeStatusRpc,
  WsPatchyListPatchesRpc,
  WsPatchySignInRpc,
  WsPatchyCancelSignInRpc,
  WsPatchyTakeWindowSignInRpc,
  WsPatchySignOutRpc,
  WsPatchyWindowLoggedOutRpc,
  WsPatchySetUpBuildingRpc,
  WsPatchyCancelBuildingSetupRpc,
  WsPatchyRecheckBuildingRpc,
  ...CONNECTION_TOOL_RPCS,
  ...PATCHY_ASSISTANT_RPCS,
  ...PATCHY_SCHEDULE_RPCS,
  ...PATCHY_PROPOSAL_RPCS,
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
