import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestratorMcpEnvironmentLink,
  OrchestratorMcpFailure,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@patchy-desktop/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { linksInput, linksResult, rankPeers } from "./PeerPlacement.ts";

const link = (
  label: string,
  overrides: Partial<OrchestratorMcpEnvironmentLink> = {},
): OrchestratorMcpEnvironmentLink => ({
  label,
  environmentId: EnvironmentId.make(label),
  status: "reachable",
  access: "auto",
  expiresAt: "2030-01-01T00:00:00.000Z",
  lastError: null,
  ...overrides,
});
const listed = (...links: OrchestratorMcpEnvironmentLink[]) => ({
  environmentId: EnvironmentId.make("here"),
  links,
  notListed: "Link it",
});
const platform = { os: "darwin", arch: "arm64" } as const;
const machine = {
  pressure: { memory: "none", cpu: "none", io: "none", disk: "none" } as const,
  cpuCount: 8,
  cpuUsedPercent: 20,
  memoryAvailableGb: 8,
  memoryTotalGb: 16,
  diskFreeGb: 40,
};

it.effect(
  "only probes writable live links and checks the requested platform before the provider",
  () =>
    Effect.gen(function* () {
      const driverKind = ProviderDriverKind.make("codex");
      const inspected: string[] = [];
      const checked: string[] = [];
      const result = yield* rankPeers(
        listed(
          link("here"),
          link("reader", { access: "read-only" }),
          link("expired", { status: "expired" }),
          link("offline", { status: "unreachable" }),
          ...["failed", "wrong-id", "linux", "intel", "disabled", "mini"].map((id) => link(id)),
        ),
        { ...platform, driverKind },
        (id) => {
          inspected.push(id);
          if (id === "failed")
            return Effect.fail(
              new OrchestratorMcpFailure({ code: "capability_denied", message: "revoked" }),
            );
          return Effect.succeed({
            environmentId: id === "wrong-id" ? EnvironmentId.make("other") : id,
            platform:
              id === "linux"
                ? { ...platform, os: "linux" as const }
                : id === "intel"
                  ? { ...platform, arch: "x64" as const }
                  : platform,
            machine,
          });
        },
        (id) => {
          checked.push(id);
          return Effect.succeed({
            providers: [
              {
                driverKind,
                providerInstanceId: ProviderInstanceId.make("codex"),
                displayName: null,
                models: [],
                constraints: [],
                canRunChildTask: id === "mini",
                canRunCrossProviderChildTask: false,
              },
            ],
          });
        },
      );
      expect(inspected.sort()).toEqual([
        "disabled",
        "failed",
        "intel",
        "linux",
        "mini",
        "wrong-id",
      ]);
      expect(checked.sort()).toEqual(["disabled", "mini"]);
      expect((yield* Schema.encodeEffect(linksResult)(result)).candidates).toMatchObject([
        { environmentId: "mini" },
      ]);
    }),
);

it.effect(
  "ranks new tasks by pressure, agents per CPU and spare cores, keeping unknown counts distinct from zero",
  () =>
    Effect.gen(function* () {
      const machines = {
        older: machine,
        busy: { ...machine, busyAgents: 2 },
        larger: { ...machine, cpuCount: 16, busyAgents: 2 },
        idle: { ...machine, busyAgents: 0 },
        "less-cpu": { ...machine, busyAgents: 0, cpuUsedPercent: 90 },
        elevated: { ...machine, busyAgents: 0, pressure: { ...machine.pressure, cpu: "elevated" } },
        stalled: { ...machine, busyAgents: 0, pressure: { ...machine.pressure, disk: "severe" } },
      } as const;
      const byId = new Map(Object.entries(machines));
      const peers = listed(...Object.keys(machines).map((id) => link(id)));
      const result = yield* rankPeers(
        peers,
        {},
        (environmentId) =>
          Effect.succeed({ environmentId, platform, machine: byId.get(environmentId)! }),
        () => Effect.die("no driver requested"),
      );
      expect(result.candidates.map((peer) => peer.environmentId)).toEqual([
        "idle",
        "less-cpu",
        "larger",
        "busy",
        "older",
        "elevated",
      ]);
    }),
);

const decodeInput = Schema.decodeUnknownOption(Schema.toCodecJson(linksInput));
it("accepts a Mac placement and rejects unknown requirements instead of dropping them", () => {
  expect(decodeInput({ bestFit: { os: "darwin" } })).toMatchObject({
    value: { bestFit: { os: "darwin" } },
  });
  expect(decodeInput({ bestFit: { os: "mac" } })._tag).toBe("None");
  expect(decodeInput({ bestFit: { platform: "darwin" } })._tag).toBe("None");
});
