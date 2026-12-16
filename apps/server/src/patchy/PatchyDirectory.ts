import {
  type EnvironmentId,
  type PatchyComputer,
  PatchyDirectory,
  type PatchyDirectoryInput,
  type PatchyDirectoryResult,
  PatchyDeviceProof,
} from "@patchy-desktop/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Forwarded } from "./PatchyAccount.ts";
import type { Credentials } from "./PatchyCredentials.ts";

const directory = Schema.decodeUnknownOption(Schema.fromJsonString(PatchyDirectory));
const ticket = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      proof: PatchyDeviceProof,
    }),
  ),
);
const verification = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      verified: Schema.Literal(true),
    }),
  ),
);

type DirectoryRequest = PatchyDirectoryInput["request"];
type Change =
  | { readonly action: "publish"; readonly host: PatchyComputer }
  | { readonly action: "remove"; readonly environmentId: EnvironmentId }
  | { readonly action: "read" }
  | {
      readonly action: "primary";
      readonly primary: PatchyDirectory["primary"];
      readonly expected: PatchyDirectory["primary"];
    }
  | {
      readonly action: "proof";
      readonly environmentId: EnvironmentId;
      readonly proofKeyThumbprint: string;
    };

export interface DeviceProof {
  readonly environmentId: string;
  readonly proofKeyThumbprint: string;
  readonly proof: string;
}

export const directoryCommand = (
  request: Exclude<DirectoryRequest, { _tag: "publish" | "retire" }>,
  environmentId: EnvironmentId,
): Change => {
  switch (request._tag) {
    case "read":
      return { action: "read" };
    case "remove":
      return { action: "remove", environmentId };
    case "primary":
      return { action: "primary", expected: request.expected, primary: request.primary };
    case "proof":
      return {
        action: "proof",
        environmentId: request.environmentId,
        proofKeyThumbprint: request.proofKeyThumbprint,
      };
  }
};

/** Only requests made through the host's own consented Desktop sign-in can use the directory. */
export function makeDirectory(input: {
  readonly credentials: Pick<Credentials, "held">;
  readonly forward: (
    request: HttpClientRequest.HttpClientRequest,
    generation: number,
  ) => Effect.Effect<Forwarded>;
  readonly supported: Effect.Effect<boolean | undefined>;
}) {
  const post = Effect.fn("PatchyDirectory.post")(function* (
    generation: number,
    command: Change | ({ readonly action: "verify" } & DeviceProof),
  ) {
    const held = yield* input.credentials.held;
    if (held.kind !== "pair" || held.generation !== generation || !held.pair.directorySession)
      return undefined;
    const request = HttpClientRequest.post(`${held.pair.instanceUrl}/api/desktop/directory`).pipe(
      HttpClientRequest.bodyJsonUnsafe(command),
    );
    const result = yield* input
      .forward(request, generation)
      .pipe(Effect.timeoutOption(Duration.seconds(12)));
    if (
      Option.isNone(result) ||
      result.value.kind !== "answer" ||
      (yield* input.credentials.held).generation !== generation
    )
      return undefined;
    return result.value.answer;
  });

  const updateDirectory = Effect.fn("PatchyDirectory.update")(function* (
    generation: number,
    command: Change,
  ): Effect.fn.Return<PatchyDirectoryResult> {
    const held = yield* input.credentials.held;
    if (held.generation !== generation || held.kind !== "pair") return { _tag: "unsupported" };
    if (!held.pair.directorySession) {
      // Installations signed in before discovery shipped need new consent, not a local assistant.
      const supported = yield* input.supported;
      return {
        _tag: supported === undefined ? "offline" : supported ? "reconnect" : "unsupported",
      };
    }
    const answer = yield* post(generation, command);
    if (!answer || answer.status >= 500) return { _tag: "offline" };
    if (answer.status === 401 || (command.action === "read" && answer.status === 403))
      return { _tag: "reconnect" };
    if (answer.status === 409) return { _tag: "conflict" };
    if (answer.status !== 200) return { _tag: "refused" };
    if (command.action === "proof") {
      const result = ticket(answer.text);
      return Option.isSome(result)
        ? { _tag: "proof", proof: result.value.proof }
        : { _tag: "refused" };
    }
    const result = directory(answer.text);
    return Option.isSome(result) ? { _tag: "ready", directory: result.value } : { _tag: "offline" };
  });
  const verifyDeviceProof = Effect.fn("PatchyDirectory.verifyDeviceProof")(function* (
    proof: DeviceProof,
  ) {
    const held = yield* input.credentials.held;
    const answer = yield* post(held.generation, {
      action: "verify",
      environmentId: proof.environmentId,
      proofKeyThumbprint: proof.proofKeyThumbprint,
      proof: proof.proof,
    });
    return answer?.status === 200 && Option.isSome(verification(answer.text));
  });
  return { updateDirectory, verifyDeviceProof };
}
