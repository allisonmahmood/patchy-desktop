// A check owns no session. The host resolves every capability and only passes JSON into QuickJS.
import type { ProjectId } from "@patchy-desktop/contracts/baseSchemas";
import { TextGenerationError } from "@patchy-desktop/contracts/git";
import type { ModelSelection } from "@patchy-desktop/contracts/modelSelection";
import type { OrchestrationV2AppThread } from "@patchy-desktop/contracts/orchestrationV2";
import {
  ApprovedAssistantCheck,
  type AssistantCheck,
  AssistantCheckStatus,
  relayToolsOff,
} from "@patchy-desktop/contracts/patchy";
import { textGeneratorForSelection } from "@patchy-desktop/contracts/settings";
import * as SecretResolver from "@patchy-desktop/secret-provider-core/server/SecretResolver";
import { stableStringify } from "@patchy-desktop/shared/relaySigning";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import { canAskWatchman, routeOptions } from "./WatchmanRoute.ts";
import * as Providers from "../provider/ProviderRegistry.ts";
import * as Settings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as PatchyAccount from "./PatchyAccount.ts";
import * as PatchyApps from "./PatchyApps.ts";
import { routeNow } from "./PatchyAgentTools.ts";
import { isRead, reachesPatchy } from "./PatchyReach.ts";
import { makeConnections } from "./WatchmanConnections.ts";
import { type CheckFailed, hold, type ReadInput, runScript } from "./WatchmanSandbox.ts";

const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));
export const encodeCheck = Schema.encodeSync(Schema.fromJsonString(ApprovedAssistantCheck));
export const decodeCheck = Schema.decodeUnknownSync(Schema.fromJsonString(ApprovedAssistantCheck));
export const sameCheck = Schema.toEquivalence(ApprovedAssistantCheck);

const Decision = Schema.Literals(["yes", "no", "unclear"]);
type Decision = typeof Decision.Type;

// Keep a cursor and fingerprints, never a second copy of the input or the output.
const CheckState = Schema.Struct({
  status: AssistantCheckStatus,
  cursor: Schema.NullOr(Schema.String),
  answer: Schema.optionalKey(
    Schema.Struct({
      input: Schema.String,
      evidence: Schema.String,
      decision: Decision,
    }),
  ),
  lastWake: Schema.optionalKey(Schema.String),
  failedInput: Schema.optionalKey(Schema.String),
  /** Held since then with no card yet. Held without it means the person has been told. */
  unreportedSince: Schema.optionalKey(Schema.String),
  /** A timer slot already settled, even if the scheduler has not advanced its clock yet. */
  scheduledFor: Schema.optionalKey(Schema.String),
});
export type CheckState = typeof CheckState.Type;
export const encodeState = Schema.encodeSync(Schema.fromJsonString(CheckState));
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(CheckState));
export const decodeState = (raw: string | null) => (raw === null ? undefined : decode(raw));

type CheckThread = Pick<
  OrchestrationV2AppThread,
  "id" | "projectId" | "modelSelection" | "toolOverrides"
>;
type Attempt<A> = Effect.Effect<A, CheckFailed>;
export interface Evaluation {
  readonly check: ApprovedAssistantCheck;
  readonly now: string;
  readonly due: boolean;
  readonly repeat: boolean;
  readonly manual?: boolean;
  readonly previous: CheckState | undefined;
  readonly read: (input: ReadInput) => Attempt<unknown>;
  readonly ask: (evidence: string, count: Effect.Effect<void>) => Attempt<Decision>;
  readonly verify: Attempt<void>;
  readonly hash: (text: string) => Effect.Effect<string>;
}

export const evaluate = Effect.fn("Watchman.evaluate")(function* (input: Evaluation) {
  const { check, previous, now, due, repeat, hash } = input;
  let answer = previous?.answer;
  let calls = previous?.status.modelCalls ?? 0;
  let requested = false;
  let dispatched: string | undefined;
  let remainingReads = 6;
  // Keep existing patch checkpoints valid. MCP object key order can vary between reads.
  const fingerprint = (request: ReadInput, reply: unknown) =>
    Effect.try({
      try: () =>
        request.server === undefined
          ? json([request.patch, request.tool, reply])
          : stableStringify(["server", request.server, request.tool, reply]),
      catch: () => hold("Couldn’t compare the read. Request a smaller result."),
    }).pipe(Effect.flatMap(hash));
  const attempt = Effect.gen(function* () {
    const observations: string[] = [];
    const reads: ReadInput[] = [];
    let reused = false;
    yield* input.verify;
    const result = yield* runScript(
      {
        code: check.code,
        now,
        due,
        cursor: previous?.cursor ?? null,
      },
      (request) =>
        Effect.gen(function* () {
          yield* input.verify;
          if (request.action === "read") {
            const { patch, server, tool } = request.input;
            if (
              !check.reads?.some(
                (ref) => ref.patch === patch && ref.server === server && ref.tool === tool,
              )
            ) {
              return yield* hold("The check asked for a read outside its approved tools.");
            }
            if (--remainingReads < 0) return yield* hold("The check exceeded its read limit.");
            const reply = yield* input.read(request.input);
            reads.push(request.input);
            observations.push(yield* fingerprint(request.input, reply));
            return reply;
          }
          if (!check.question || !check.model || observations.length === 0) {
            return yield* hold("Watchman needs an approved question and a fresh read.");
          }
          const evidence = json(request.evidence);
          const key = yield* hash(evidence);
          const source = observations.join(".");
          // A time stamp in the script cannot turn unchanged reads into idle inference.
          if (answer && (answer.input === source || answer.evidence === key)) {
            reused = true;
            return answer.decision;
          }
          if (!due && !input.manual && previous?.failedInput === source)
            return yield* hold("Watchman couldn’t answer. Try again or wait for a change.");
          if (requested) return yield* hold("The source changed and needs another model check.");
          requested = true;
          const decision = yield* input.ask(
            evidence,
            Effect.sync(() => {
              calls++;
              dispatched = source;
            }),
          );
          // A disconnected or switched account invalidates an answer still in flight.
          yield* input.verify;
          dispatched = undefined;
          answer = { input: source, evidence: key, decision };
          return decision;
        }),
    );
    yield* input.verify;
    // A reply may have landed during inference or at the cutoff. Revalidate the exact reads,
    // including the original cursor, before releasing work or advancing the checkpoint.
    if (due || requested || result.action === "wake") {
      for (const [index, request] of reads.entries()) {
        yield* input.verify;
        const latest = yield* input.read(request);
        if ((yield* fingerprint(request, latest)) !== observations[index]) return undefined;
      }
      yield* input.verify;
    }
    const key = repeat && observations.length > 0 ? observations.join(".") : undefined;
    // A final code-only branch can omit context reads that an earlier model check needed.
    const duplicate =
      key !== undefined &&
      (key === previous?.lastWake || (due && previous?.lastWake?.startsWith(key + ".") === true));
    const wake = result.action === "wake" && !duplicate;
    const state: CheckState = {
      status: {
        checkedAt: now,
        lastSuccessAt: now,
        outcome: wake ? "wake" : "quiet",
        reason:
          duplicate || (reused && !wake)
            ? "No change"
            : wake
              ? "Condition met"
              : "Condition not met",
        checks: (previous?.status.checks ?? 0) + 1,
        modelCalls: calls,
      },
      cursor: result.cursor,
      ...(previous?.scheduledFor ? { scheduledFor: previous.scheduledFor } : {}),
      ...(answer ? { answer } : {}),
      ...(previous?.lastWake ? { lastWake: previous.lastWake } : {}),
      ...(key && wake ? { lastWake: key } : {}),
    };
    return { state, data: wake && result.data !== undefined ? json(result.data) : undefined };
  });
  // Re-run the code once from the original cursor if a concurrent change overtook the read.
  // Both attempts share the time, read and model budgets.
  return yield* Effect.gen(function* () {
    const result = (yield* attempt) ?? (yield* attempt);
    if (!result) return yield* hold("The source kept changing. Check again.");
    return result;
  }).pipe(
    Effect.timeoutOrElse({
      duration: "40 seconds",
      orElse: () => Effect.fail(hold("The check took too long.")),
    }),
    Effect.catch((error) =>
      Effect.succeed({
        state: {
          cursor: null,
          ...previous,
          ...(answer ? { answer } : {}),
          ...(dispatched ? { failedInput: dispatched } : {}),
          status: {
            checkedAt: now,
            lastSuccessAt: previous?.status.lastSuccessAt ?? null,
            outcome: "held",
            reason: error.message,
            checks: (previous?.status.checks ?? 0) + 1,
            modelCalls: calls,
          },
        } satisfies CheckState,
        data: undefined,
      }),
    ),
  );
});

const noAccess = () => hold("Couldn’t check. Review the assistant’s Patchy access and sign-in.");
const noModel = () =>
  hold("Watchman couldn’t answer. Check the selected model, sign-in and usage limits.");
const changed = () => hold("The approved account or model has changed. Ask for a new check.");
const readFailed = () => hold("Couldn’t read the latest data from Patchy.");

export const make = Effect.gen(function* () {
  const providers = yield* Providers.ProviderRegistry;
  const settings = (yield* Settings.ServerSettingsService).getSettings.pipe(
    Effect.mapError(noAccess),
  );
  const fs = yield* FileSystem.FileSystem;
  const digest = yield* Digest.Digest;
  const hash = (value: string) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(value))
      .pipe(Effect.map(Hex.encode), Effect.orDie);
  const apps = yield* Effect.serviceOption(PatchyApps.PatchyApps);
  const connections = yield* makeConnections(hash);
  const account = yield* Effect.serviceOption(PatchyAccount.PatchyAccount);
  const text = yield* Effect.serviceOption(TextGeneration.TextGeneration);
  const models = yield* Semaphore.make(1);
  const secrets = yield* Effect.serviceOption(SecretResolver.SecretResolver);
  const credential = (value: Parameters<typeof requireSettingsSecret>[1]) =>
    typeof value === "string"
      ? Effect.succeed(value)
      : Option.isSome(secrets)
        ? requireSettingsSecret(secrets.value, value).pipe(Effect.mapError(noModel))
        : Effect.fail(noModel());

  const destination = Effect.fn("Watchman.destination")(function* (
    selection: ModelSelection,
    projectId: ProjectId,
  ) {
    const current = yield* settings;
    const generator = textGeneratorForSelection(current, selection.instanceId);
    if (generator) {
      if (!generator.enabled) return yield* noModel();
      return {
        destination: generator.baseUrl,
        routeKey: yield* hash(
          json([generator.kind, generator.baseUrl, yield* credential(generator.apiKey)]),
        ),
      };
    }
    const provider = (yield* providers.getProviders).find(
      (p) => p.instanceId === selection.instanceId,
    );
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    if (!provider || !canAskWatchman(provider, selection, current, projectId, now))
      return yield* noModel();
    const instance = current.providerInstances[selection.instanceId];
    const environment = yield* Effect.forEach(instance?.environment ?? [], (variable) =>
      Effect.map(credential(variable.value), (value) => [variable.name, value]),
    );
    // An unrelated catalog or compaction preference is not part of the processing destination.
    const { email, profileId, workspaceId, endpoint } = provider.auth;
    return {
      ...(provider.driver === "claudeAgent" ? { claudeAuth: provider.auth } : {}),
      destination: [provider.displayName ?? selection.instanceId, endpoint, email]
        .filter(Boolean)
        .join(" · "),
      routeKey: yield* hash(
        json([
          provider.driver,
          email,
          profileId,
          workspaceId,
          endpoint,
          environment,
          Option.getOrUndefined(routeOptions(instance?.config ?? {})),
        ]),
      ),
    };
  });

  const verifiedDestination = Effect.fn("Watchman.verifiedDestination")(function* (
    modelSelection: ModelSelection,
    projectId: ProjectId,
  ): Effect.fn.Return<
    Pick<ApprovedAssistantCheck, "destination" | "routeKey" | "apiProvider">,
    CheckFailed
  > {
    const snapshot = yield* destination(modelSelection, projectId);
    if (!("claudeAuth" in snapshot)) return snapshot;
    const { claudeAuth, ...route } = snapshot;
    const probe = Option.getOrUndefined(text)?.checkWatchmanAuth;
    if (!probe) return yield* noModel();
    const result = yield* probe({ modelSelection, projectId, auth: claudeAuth }).pipe(
      // Include time queued behind an update. Allow for cold CLI startup on Windows.
      Effect.timeout("20 seconds"),
      Effect.orElseSucceed(() => "unavailable" as const),
    );
    if (result === "changed")
      return yield* hold(
        "Watchman couldn’t match the Claude account or hub. Check the provider and its managed settings.",
      );
    if (result === "signedOut")
      return yield* hold("Watchman can’t use the selected Claude sign-in. Check it in Providers.");
    if (result === "managedMcp")
      return yield* hold(
        "Watchman can’t run an isolated check with Claude’s managed tools enabled.",
      );
    if (result === "unavailable")
      return yield* hold(
        "Watchman couldn’t verify Claude in safe mode. Check for an update in Providers.",
      );
    return { ...route, ...result };
  });

  const source = Effect.fn("Watchman.source")(function* (thread: CheckThread) {
    const current = yield* settings;
    if (
      Option.isNone(account) ||
      relayToolsOff(current, thread.projectId, "patchy").includes("read_patch") ||
      !reachesPatchy(
        routeNow(current, {
          ...thread,
          providerInstanceId: thread.modelSelection.instanceId,
        }),
      )
    ) {
      return yield* noAccess();
    }
    const binding = yield* account.value.scheduleSource;
    if (!binding) return yield* noAccess();
    return binding;
  });

  // A queued job may outlive the access that let the check read its evidence.
  const verifySource = Effect.fn("Watchman.verifySource")(function* (
    check: ApprovedAssistantCheck,
    thread: CheckThread,
  ) {
    yield* connections.verify(check, thread);
    if (!check.reads?.some((read) => read.patch !== undefined)) return undefined;
    const binding = yield* source(thread);
    if (!check.account || json(binding.identity) !== json(check.account)) return yield* changed();
    return binding.generation;
  });

  const verifyApproval = Effect.fn("Watchman.verifyApproval")(function* (
    check: ApprovedAssistantCheck,
    thread: CheckThread,
  ) {
    yield* verifySource(check, thread);
    if (
      check.model &&
      (yield* destination(check.model, thread.projectId)).routeKey !== check.routeKey
    )
      return yield* changed();
  });

  const prepare = Effect.fn("Watchman.prepare")(function* (
    check: AssistantCheck,
    thread: CheckThread,
    override: ModelSelection | null,
  ) {
    const { code, question, condition, reads } = check;
    yield* runScript({ code, now: "", due: false, cursor: null });
    const identity = reads?.some((read) => read.patch !== undefined)
      ? (yield* source(thread)).identity
      : undefined;
    if (question && !reads?.length)
      return yield* hold("A Watchman question needs at least one approved read.");
    const model = question ? (override ?? (yield* settings).watchmanModelSelection) : null;
    if (question && !model)
      return yield* hold("Choose a Watchman model in Settings or on the assistant first.");
    const approved = yield* connections.prepare(check, thread);
    return {
      code,
      condition,
      ...(question ? { question } : {}),
      ...(reads ? { reads } : {}),
      ...(identity ? { account: identity } : {}),
      ...(approved.length ? { connections: approved } : {}),
      ...(model ? { model, ...(yield* verifiedDestination(model, thread.projectId)) } : {}),
    } satisfies ApprovedAssistantCheck;
  });

  const run = Effect.fn("Watchman.run")(function* (
    input: Pick<Evaluation, "check" | "previous" | "due" | "now" | "repeat" | "manual">,
    live: Attempt<CheckThread>,
  ) {
    const { check } = input;
    let generation: number | undefined;
    const verify = Effect.gen(function* () {
      const current = yield* verifySource(check, yield* live);
      if (generation !== undefined && generation !== current) return yield* changed();
      generation = current;
    });
    const read = Effect.fn("Watchman.read")(function* (request: ReadInput) {
      if (request.server !== undefined) return yield* connections.read(check, live, request);
      if (Option.isNone(apps) || generation === undefined) return yield* noAccess();
      const service = apps.value;
      const listing = yield* service
        .tools("patchy", 0, generation)
        .pipe(Effect.mapError(readFailed));
      const reader = listing.tools.find((tool) => tool.name === "read_patch" && isRead(tool));
      if (!reader) return yield* noAccess();
      yield* verify;
      const result = yield* service
        .call("patchy", reader, request, generation)
        .pipe(Effect.mapError(readFailed));
      if (result.isError || result.skipped > 0) return yield* readFailed();
      const body = result.texts.join("\n");
      if (result.structured === undefined && !body) return yield* readFailed();
      return result.structured ?? Option.getOrElse(parseJson(body), () => body);
    });
    const ask = Effect.fn("Watchman.ask")(
      function* (evidence: string, count: Effect.Effect<void>) {
        const { model, question } = check;
        const generate = Option.getOrUndefined(text)?.generateWatchmanDecision;
        if (!generate || !model || !question) return yield* noModel();
        const { projectId } = yield* live;
        const current = yield* verifiedDestination(model, projectId);
        if (
          current.routeKey !== check.routeKey ||
          (check.apiProvider !== undefined && current.apiProvider !== check.apiProvider)
        )
          return yield* changed();
        const cwd = yield* fs
          .makeTempDirectoryScoped({ prefix: "patchy-check-" })
          .pipe(Effect.mapError(noModel));
        yield* verify;
        const onDispatch = Effect.gen(function* () {
          yield* verify;
          if ((yield* destination(model, projectId)).routeKey !== check.routeKey)
            return yield* changed();
          yield* count;
        }).pipe(
          Effect.mapError(
            (error) =>
              new TextGenerationError({
                operation: "generateWatchmanDecision",
                detail: error.message,
              }),
          ),
        );
        const decision = yield* generate({
          onDispatch,
          modelSelection: model,
          projectId,
          cwd,
          evidence,
          question,
        }).pipe(Effect.mapError(noModel));
        if ((yield* destination(model, projectId)).routeKey !== check.routeKey)
          return yield* changed();
        return decision;
      },
      Effect.scoped,
      models.withPermits(1),
    );
    const result = yield* evaluate({ ...input, read, ask, verify, hash });
    return { ...result, verify };
  });

  return {
    prepare,
    listTools: connections.list,
    run,
    verifySource,
    verifyApproval,
    defaultModel: Effect.map(settings, (current) => current.watchmanModelSelection),
  };
});
