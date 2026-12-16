import type { EnvironmentId } from "@patchy-desktop/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ServerEnvironmentIdentity } from "../../environment/ServerEnvironment.ts";
import { PatchyAccount } from "../../patchy/PatchyAccount.ts";

/** Auth groups mounted without the host's account cannot issue direct credentials. */
export class DirectDeviceProof extends Context.Reference<
  | {
      readonly environmentId: EnvironmentId;
      readonly verifyDeviceProof: PatchyAccount["Service"]["verifyDeviceProof"];
    }
  | undefined
>("patchy/DirectDeviceProof", { defaultValue: () => undefined }) {}

export const layer = Layer.effect(
  DirectDeviceProof,
  Effect.gen(function* () {
    const account = yield* PatchyAccount;
    const identity = yield* ServerEnvironmentIdentity;
    return {
      environmentId: yield* identity.getEnvironmentId,
      verifyDeviceProof: account.verifyDeviceProof,
    };
  }),
);
