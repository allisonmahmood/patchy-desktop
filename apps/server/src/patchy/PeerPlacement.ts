import {
  CALM_HOST_PRESSURE,
  EnvironmentId,
  ExecutionEnvironmentPlatform,
  HostPressureLevel,
  NonNegativeInt,
  type OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpEnvironmentLinksResult,
  type OrchestratorMcpFailure,
  ProviderDriverKind,
  worstHostPressureLevel,
} from "@patchy-desktop/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Tool from "effect/ai/Tool";

import type { EnvironmentToolkit } from "../mcp/toolkits/environment/tools.ts";
import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";

export const busyAgents = (threads: ThreadManagementService["Service"]) =>
  threads.getShellSnapshot({ location: "active", activityCandidatesOnly: true }).pipe(
    Effect.map(({ threads }) => ({
      busyAgents: threads.filter((thread) => thread.activityRunStatus != null).length,
    })),
    // Keep an unknown count distinct from an idle machine.
    Effect.orElseSucceed(() => ({})),
  );

const requirements = Schema.Struct({
  os: Schema.optionalKey(ExecutionEnvironmentPlatform.fields.os),
  arch: Schema.optionalKey(ExecutionEnvironmentPlatform.fields.arch),
  driverKind: Schema.optionalKey(ProviderDriverKind),
});
// A misspelled requirement must not turn a constrained search into an unrestricted one.
const BestFit = Schema.StructWithRest(requirements, [
  Schema.Record(Schema.String, Schema.Unknown),
]).check(Schema.isPropertyNames(Schema.Literals(Object.keys(requirements.fields))));
export const linksInput = Schema.Struct({
  bestFit: Schema.optionalKey(
    BestFit.annotate({
      description:
        'Rank peers for new tasks. Use {} for any or {"os":"darwin"} for a Mac. Optional driverKind requires a runnable provider.',
    }),
  ),
});
const Candidate = Schema.Struct({
  environmentId: EnvironmentId,
  platform: ExecutionEnvironmentPlatform,
  pressure: HostPressureLevel,
  busyAgents: Schema.optionalKey(NonNegativeInt),
  cpuCount: Schema.Number,
  cpuUsedPercent: Schema.NullOr(Schema.Number),
  memoryAvailableGb: Schema.Number,
});
export const linksResult = Schema.Struct({
  ...OrchestratorMcpEnvironmentLinksResult.fields,
  candidates: Schema.optionalKey(Schema.Array(Candidate)),
});

type Candidate = typeof Candidate.Type;
type Environment = Pick<
  Tool.Success<typeof EnvironmentToolkit.tools.pd_environment_read>,
  "environmentId" | "platform" | "machine"
>;

const load = (peer: Candidate) =>
  peer.busyAgents === undefined ? Infinity : peer.busyAgents / Math.max(1, peer.cpuCount);

const spareCores = (peer: Candidate) =>
  peer.cpuUsedPercent === null ? 0 : peer.cpuCount * (1 - peer.cpuUsedPercent / 100);

// Selection is read-only. The caller pins each launch (and any retry) to one environmentId.
export const rankPeers = Effect.fn("PeerPlacement.rankPeers")(function* (
  listed: OrchestratorMcpEnvironmentLinksResult,
  bestFit: typeof BestFit.Type,
  read: (id: EnvironmentId) => Effect.Effect<Environment, OrchestratorMcpFailure>,
  capabilities: (
    id: EnvironmentId,
  ) => Effect.Effect<Pick<OrchestratorMcpCapabilitiesResult, "providers">, OrchestratorMcpFailure>,
) {
  const inspect = Effect.fnUntraced(function* (id: EnvironmentId) {
    const { environmentId, platform, machine } = yield* read(id);
    if (
      id !== environmentId ||
      machine === undefined ||
      (bestFit.os !== undefined && platform.os !== bestFit.os) ||
      (bestFit.arch !== undefined && platform.arch !== bestFit.arch)
    )
      return [];
    const pressure = worstHostPressureLevel({ ...CALM_HOST_PRESSURE, ...machine.pressure });
    if (pressure === "severe") return [];
    if (bestFit.driverKind !== undefined) {
      const { providers } = yield* capabilities(id);
      if (!providers.some((p) => p.driverKind === bestFit.driverKind && p.canRunChildTask))
        return [];
    }
    const { busyAgents, cpuCount, cpuUsedPercent, memoryAvailableGb } = machine;
    return [
      {
        environmentId,
        platform,
        pressure,
        ...(busyAgents === undefined ? {} : { busyAgents }),
        cpuCount,
        cpuUsedPercent,
        memoryAvailableGb,
      },
    ];
  });
  const inspected = yield* Effect.forEach(
    listed.links.filter(
      (link) =>
        link.environmentId !== listed.environmentId &&
        link.status === "reachable" &&
        link.access !== "read-only",
    ),
    (link) =>
      inspect(link.environmentId).pipe(
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => []),
      ),
    { concurrency: 4 },
  );
  return {
    ...listed,
    notListed:
      "Only use candidates for this request. If none match, report it without linking or switching machines.",
    candidates: inspected
      .flat()
      .sort(
        (a, b) =>
          Number(a.pressure === "elevated") - Number(b.pressure === "elevated") ||
          load(a) - load(b) ||
          spareCores(b) - spareCores(a) ||
          b.memoryAvailableGb - a.memoryAvailableGb ||
          a.environmentId.localeCompare(b.environmentId),
      ),
  };
});
