import type { EnvironmentId } from "@patchy-desktop/contracts";
import { DirectDevice } from "@patchy-desktop/client-runtime/connection";
import {
  createRuntimeCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@patchy-desktop/client-runtime/state/runtime";
import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";

const pair = createRuntimeCommand(connectionAtomRuntime, {
  label: "patchy:pair-computer",
  execute: DirectDevice.pair,
});
const forget = createRuntimeCommand(connectionAtomRuntime, {
  label: "patchy:forget-computers",
  execute: DirectDevice.forgetAll,
});

// Sign-out must also fence a registration already writing its credential.
let account = new AbortController();
const pairing = new Set<Promise<unknown>>();

export async function pairDiscoveredComputer(
  input: DirectDevice.PairInput & { readonly signal: AbortSignal },
): Promise<void> {
  const signal = AbortSignal.any([input.signal, account.signal]);
  signal.throwIfAborted();
  const operation = runAtomCommand(appAtomRegistry, pair, input, { signal, reportFailure: false });
  pairing.add(operation);
  try {
    const result = await operation;
    signal.throwIfAborted();
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  } finally {
    pairing.delete(operation);
  }
}

export async function forgetDiscoveredComputers(
  keepSession?: string,
): Promise<readonly EnvironmentId[]> {
  account.abort();
  await Promise.allSettled(pairing);
  const result = await runAtomCommand(appAtomRegistry, forget, keepSession, {
    reportFailure: false,
  });
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  account = new AbortController();
  return result.value;
}
