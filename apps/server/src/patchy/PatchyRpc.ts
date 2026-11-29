// Patchy prototype: answers the UI's Patchy calls: patchy.status, patchy.listPatches and the
// assistants' calls (Assistants.ts). ws.ts spreads patchyRpcHandlers into the base's handlers.
// The list comes from the signed-in `patchy` CLI, run with the environment applyPatchyEnvironment set.
// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalDateInEffect:off effectFnOpportunity:off -- one short CLI call with a wall-clock cache
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import {
  type AssistantFileRef,
  type AssistantRef,
  type CreateAssistantInput,
  PATCHY_WS_METHODS,
  PatchyAssistantError,
  type SetAssistantReachInput,
  type UpdateAssistantInput,
  type WriteAssistantFileInput,
  type PatchyListPatchesInput,
  type PatchyPatch,
  type PatchyPatchList,
  type PatchyStatus,
} from "@patchy-desktop/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Assistants from "./Assistants.ts";
import { patchyProjectsFolder, readPatchyConnection } from "./PatchyConnection.ts";
import { readablePatchName } from "./PatchyProjects.ts";

export const patchyStatus = Effect.sync((): PatchyStatus => {
  const connection = readPatchyConnection();
  return {
    connected: connection !== undefined,
    person: connection?.person.name ?? null,
    email: connection?.person.email ?? null,
    company: connection?.person.company ?? null,
    instanceUrl: connection?.instanceUrl ?? null,
    homeUrl: connection?.homeUrl ?? null,
    signInUrl: connection === undefined ? null : (connection.devSignInUrl ?? connection.homeUrl),
    projectsFolder: connection === undefined ? null : patchyProjectsFolder(),
  };
});

const CliPatch = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  address: Schema.String,
  tier: Schema.Number,
  description: Schema.NullOr(Schema.String),
  owner: Schema.Struct({ name: Schema.String }),
  state: Schema.String,
});
const decodeCliList = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ patches: Schema.Array(CliPatch) })),
);

// The client caches and refreshes the list itself; this only joins calls that land together.
const CACHE_MS = 2_000;
let cache: { readonly at: number; readonly list: PatchyPatchList } | undefined;

const runPatchyList = (binDir: string) =>
  Effect.callback<string, string>((resume) => {
    const child = NodeChildProcess.execFile(
      NodePath.join(binDir, "patchy"),
      ["list", "--json"],
      { env: process.env, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => {
        resume(
          error === null
            ? Effect.succeed(stdout)
            : Effect.fail(`patchy list failed: ${error.message.split("\n")[0] ?? "unknown error"}`),
        );
      },
    );
    return Effect.sync(() => child.kill());
  });

export const patchyListPatches = (input: PatchyListPatchesInput) =>
  Effect.gen(function* () {
    const connection = readPatchyConnection();
    if (connection === undefined) return { patches: [], error: null } satisfies PatchyPatchList;
    if (input.refresh !== true && cache !== undefined && Date.now() - cache.at < CACHE_MS) {
      return cache.list;
    }
    const result = yield* runPatchyList(connection.cli.binDir).pipe(
      Effect.map((stdout) =>
        Option.match(decodeCliList(stdout), {
          onNone: (): PatchyPatchList => ({
            patches: cache?.list.patches ?? [],
            error: "Patchy's patch list could not be read.",
          }),
          onSome: ({ patches }): PatchyPatchList => ({
            patches: patches
              .filter((patch) => patch.state === "live")
              .map((patch): PatchyPatch => ({
                id: patch.id,
                name: patch.name,
                title: readablePatchName(patch.name),
                address: patch.address,
                tier: patch.tier,
                description: patch.description ?? "",
                owner: patch.owner.name,
              })),
            error: null,
          }),
        }),
      ),
      Effect.catch((message) =>
        Effect.succeed<PatchyPatchList>({ patches: cache?.list.patches ?? [], error: message }),
      ),
    );
    if (result.error === null) cache = { at: Date.now(), list: result };
    return result;
  });

const M = PATCHY_WS_METHODS;
type AssistantRefInput = typeof AssistantRef.Type;
type AssistantFileRefInput = typeof AssistantFileRef.Type;

/**
 * The server-lifetime services Patchy's handlers use, captured once and provided to each
 * connection's handler layer, as ws.ts does for the base's own. Optional, so a server built
 * without them (the base's own ws tests) still serves everything else.
 */
export const patchyRpcServices = Effect.map(
  Effect.serviceOption(Assistants.Assistants),
  Option.match({
    onNone: () => Layer.empty,
    onSome: (assistants) => Layer.succeed(Assistants.Assistants, assistants),
  }),
);

const unavailable = new PatchyAssistantError({
  reason: "failed",
  message: "Assistants aren't running on this server.",
});

/**
 * Every Patchy RPC's handler, for the base's handler table (ws.ts). The assistants service comes
 * from each connection's layer (patchyRpcServices).
 */
const use =
  <I, A>(
    f: (
      assistants: Assistants.Assistants["Service"],
      input: I,
    ) => Effect.Effect<A, PatchyAssistantError>,
  ) =>
  (input: I) =>
    Effect.flatMap(
      Effect.serviceOption(Assistants.Assistants),
      Option.match({
        onNone: () => Effect.fail(unavailable),
        onSome: (assistants) => f(assistants, input),
      }),
    );

export const patchyRpcHandlers = {
  [M.patchyStatus]: (_input: {}) => patchyStatus,
  [M.patchyListPatches]: (input: PatchyListPatchesInput) => patchyListPatches(input),
  [M.listAssistants]: use((a, _input: {}) => Effect.map(a.list, (assistants) => ({ assistants }))),
  [M.getAssistant]: use((a, input: AssistantRefInput) => a.get(input.id)),
  [M.createAssistant]: use((a, input: CreateAssistantInput) => a.create(input)),
  [M.updateAssistant]: use((a, input: UpdateAssistantInput) => a.update(input)),
  [M.archiveAssistant]: use((a, input: AssistantRefInput) => a.archive(input.id)),
  [M.restoreAssistant]: use((a, input: AssistantRefInput) => a.restore(input.id)),
  [M.deleteAssistant]: use((a, input: AssistantRefInput) => Effect.as(a.remove(input.id), {})),
  [M.readAssistantFile]: use((a, input: AssistantFileRefInput) => a.readFile(input.id, input.file)),
  [M.writeAssistantFile]: use((a, input: WriteAssistantFileInput) => a.writeFile(input)),
  [M.listAssistantSkills]: use((a, input: AssistantRefInput) =>
    Effect.map(a.listSkills(input.id), (skills) => ({ skills })),
  ),
  [M.getAssistantReach]: use((a, input: AssistantRefInput) => a.getReach(input.id)),
  [M.setAssistantReach]: use((a, input: SetAssistantReachInput) => a.setReach(input)),
};
