import * as Schema from "effect/Schema";
import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { AssistantId, AssistantName } from "./patchyAssistants.ts";

// A directory entry can suggest only a private Tailscale HTTPS origin. It cannot
// steer a new Desktop install to an arbitrary URL or replace an existing route.
export const PatchyComputerUrl = Schema.String.check(
  Schema.isMaxLength(267),
  Schema.makeFilter((value) => {
    const url = URL.parse(value);
    return (
      url !== null &&
      url.protocol === "https:" &&
      url.origin === value &&
      url.hostname.length <= 253 &&
      url.port !== "0" &&
      /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/u.test(url.hostname)
    );
  }),
);
export const PatchyMainAssistant = Schema.Struct({
  environmentId: EnvironmentId,
  assistantId: AssistantId,
});
export type PatchyMainAssistant = typeof PatchyMainAssistant.Type;

export function patchyComputerLabel(label: string) {
  return (
    label
      .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
      .slice(0, 128)
      .replace(/[\p{Cs}]/gu, "")
      .trim() || "Desktop"
  );
}

export const PatchyComputer = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  url: Schema.NullOr(PatchyComputerUrl),
  assistants: Schema.Array(Schema.Struct({ id: AssistantId, name: AssistantName })).check(
    Schema.isMaxLength(64),
  ),
});
export type PatchyComputer = typeof PatchyComputer.Type;

export const PatchyDirectory = Schema.Struct({
  userId: TrimmedNonEmptyString,
  companyId: TrimmedNonEmptyString,
  hosts: Schema.Array(PatchyComputer).check(Schema.isMaxLength(64)),
  primary: Schema.NullOr(PatchyMainAssistant),
});
export type PatchyDirectory = typeof PatchyDirectory.Type;

export const PatchyDirectoryInput = Schema.Struct({
  generation: Schema.Int,
  request: Schema.Union([
    Schema.TaggedStruct("read", {}),
    Schema.TaggedStruct("publish", { url: Schema.NullOr(PatchyComputerUrl) }),
    Schema.TaggedStruct("remove", {}),
    Schema.TaggedStruct("retire", { id: AssistantId, expected: PatchyMainAssistant }),
    Schema.TaggedStruct("primary", {
      primary: Schema.NullOr(PatchyMainAssistant),
      expected: Schema.NullOr(PatchyMainAssistant),
    }),
    Schema.TaggedStruct("proof", {
      environmentId: EnvironmentId,
      proofKeyThumbprint: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{43}$/u)),
    }),
  ]),
});
export type PatchyDirectoryInput = typeof PatchyDirectoryInput.Type;

export const PatchyDirectoryResult = Schema.Union([
  Schema.TaggedStruct("ready", { directory: PatchyDirectory }),
  Schema.TaggedStruct("proof", { proof: TrimmedNonEmptyString }),
  Schema.Struct({
    _tag: Schema.Literals(["offline", "reconnect", "unsupported", "conflict", "refused"]),
  }),
]);
export type PatchyDirectoryResult = typeof PatchyDirectoryResult.Type;
