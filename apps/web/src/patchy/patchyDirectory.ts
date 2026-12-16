import {
  createEnvironmentRpcCommand,
  runAtomCommand,
} from "@patchy-desktop/client-runtime/state/runtime";
import {
  type EnvironmentId,
  PatchyComputerUrl,
  patchyComputerLabel,
  PatchyDirectory,
  type PatchyDirectoryInput,
  type PatchyDirectoryResult,
  type PatchyMainAssistant,
  WS_METHODS,
} from "@patchy-desktop/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mSource as m, msg } from "gt-react";
import { useEffect, useRef } from "react";
import { create } from "zustand";

import { isTailscaleHttpsEndpoint } from "~/components/settings/ConnectionsSettings.logic";
import { connectionAtomRuntime } from "~/connection/runtime";
import { isElectron } from "~/env";
import { persistClientSettingsUpdate } from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  desktopNetworkAccessStateAtom,
  refreshDesktopNetworkAccessState,
} from "~/state/desktopNetworkAccess";
import { useEnvironmentIdentities, usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { forgetDiscoveredComputers, pairDiscoveredComputer } from "./directPairing";
import { useAssistants } from "./patchyAssistants";
import { readPatchyStatus, usePatchyStatus } from "./patchyState";

const command = createEnvironmentRpcCommand(connectionAtomRuntime, {
  tag: WS_METHODS.patchyDirectory,
  label: "environment-data:patchy:directory",
});

type Request = PatchyDirectoryInput["request"];
type Progress = { state: "connecting" | "pending" | "failed"; code?: string; message?: string };
interface Snapshot {
  readonly state: "loading" | "ready" | "unsupported" | "offline" | "signedOut" | "reconnect";
  readonly directory: PatchyDirectory | null;
  readonly local: { environmentId: EnvironmentId; label: string; url: string | null } | null;
  readonly requests: ReadonlyMap<EnvironmentId, Progress>;
}

const isComputerUrl = Schema.is(PatchyComputerUrl);
const cacheKey = "patchy.computers";
const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      session: Schema.String,
      directory: PatchyDirectory,
    }),
  ),
);
function cached() {
  try {
    return Option.getOrNull(decode(localStorage.getItem(cacheKey)));
  } catch {
    return null;
  }
}
function remember(session: string | undefined, directory: PatchyDirectory | null) {
  try {
    if (session && directory)
      localStorage.setItem(cacheKey, JSON.stringify({ session, directory }));
    else localStorage.removeItem(cacheKey);
  } catch {
    // Private windows can still use the live directory.
  }
}

const useSnapshot = create<Snapshot>(() => ({
  state: "loading",
  directory: null,
  local: null,
  requests: new Map(),
}));
const pending = new Map<EnvironmentId, AbortController>();
function progress(id: EnvironmentId, next?: Progress) {
  useSnapshot.setState(({ requests }) => {
    const updated = new Map(requests);
    if (next) updated.set(id, next);
    else updated.delete(id);
    return { requests: updated };
  });
}
function cancel(id: EnvironmentId) {
  pending.get(id)?.abort();
  pending.delete(id);
  progress(id);
}

interface Account {
  readonly environmentId: EnvironmentId;
  readonly generation: number;
  readonly session: string | undefined;
}
let current: Account | null = null;
let cleanup = Promise.resolve();
let updates = Promise.resolve();

function isCurrent(account: Account) {
  const status = readPatchyStatus(account.environmentId);
  return (
    current === account &&
    status?.connected &&
    status.generation === account.generation &&
    status.directorySession === account.session
  );
}

const unavailable = () => new Error(m(msg("Couldn't reach Patchy. Try again.")));
async function call(account: Account, request: Request): Promise<PatchyDirectoryResult> {
  // A transient registry failure leaves the old routes blocked. Retry on the next read.
  await cleanup.catch(async () => {
    if (!isCurrent(account)) throw unavailable();
    cleanup = clearRoutes(account.session);
    await cleanup;
  });
  if (!isCurrent(account)) throw unavailable();
  const result = await runAtomCommand(
    appAtomRegistry,
    command,
    {
      environmentId: account.environmentId,
      input: { generation: account.generation, request },
    },
    { reportFailure: false },
  );
  if (!isCurrent(account)) throw unavailable();
  return result._tag === "Success" ? result.value : { _tag: "offline" };
}

// Serialize a refresh behind an in-flight edit. A slow read cannot undo a choice on this computer.
function update(request: Exclude<Request, { _tag: "proof" }>, listing?: PatchyDirectory) {
  const account = current;
  const task = updates.then(async () => {
    if (!account) throw unavailable();
    if (listing && useSnapshot.getState().directory !== listing) return;
    const result = await call(account, request).catch((error: unknown) => {
      if (current === account) useSnapshot.setState({ state: "offline" });
      throw error;
    });
    if (result._tag === "ready") {
      remember(account.session, result.directory);
      useSnapshot.setState({ state: "ready", directory: result.directory });
      return;
    }
    if (result._tag === "conflict") {
      refresh();
      throw new Error(m(msg("Your computers changed. Check the list and choose again.")));
    }
    if (result._tag === "reconnect" || result._tag === "unsupported" || result._tag === "offline") {
      useSnapshot.setState({ state: result._tag });
    } else if (request._tag === "read") useSnapshot.setState({ state: "unsupported" });
    if (result._tag === "offline") throw unavailable();
    throw new Error(m(msg("Patchy couldn't update your computers.")));
  });
  updates = task.catch(() => undefined);
  return task;
}

function refresh() {
  if (isElectron) refreshDesktopNetworkAccessState();
  if (current) void update({ _tag: "read" }).catch(() => undefined);
}
function publish(enabled: boolean) {
  return update(
    enabled
      ? { _tag: "publish", url: useSnapshot.getState().local?.url ?? null }
      : { _tag: "remove" },
  );
}
function setPrimary(primary: PatchyMainAssistant | null, expected?: PatchyMainAssistant | null) {
  const directory = useSnapshot.getState().directory;
  if (!directory) return Promise.reject(unavailable());
  return update({
    _tag: "primary",
    expected: expected === undefined ? directory.primary : expected,
    primary,
  });
}

export function retireLocalDefault(id: string, expected: PatchyMainAssistant) {
  return update({ _tag: "retire", id, expected });
}

async function clearRoutes(keepSession?: string) {
  const removed = await forgetDiscoveredComputers(keepSession);
  if (removed.length === 0) return;
  await persistClientSettingsUpdate((settings) => {
    if (!settings.patchyWorkComputer || !removed.includes(settings.patchyWorkComputer))
      return settings;
    const { patchyWorkComputer: _removed, ...rest } = settings;
    return rest;
  });
}

async function connect(environmentId: EnvironmentId) {
  const { directory, local } = useSnapshot.getState();
  const account = current;
  const host = directory?.hosts.find((h) => h.environmentId === environmentId);
  if (!account?.session || !local || !host?.url || local.environmentId === environmentId)
    throw unavailable();
  if (pending.has(environmentId)) return;
  const controller = new AbortController();
  pending.set(environmentId, controller);
  progress(environmentId, { state: "connecting" });
  const active = () => !controller.signal.aborted && isCurrent(account);
  try {
    await pairDiscoveredComputer({
      environmentId,
      session: account.session,
      url: host.url,
      label: local.label,
      signal: controller.signal,
      proof: async (proofKeyThumbprint) => {
        const result = await call(account, { _tag: "proof", environmentId, proofKeyThumbprint });
        if (!active() || result._tag !== "proof") throw unavailable();
        return result.proof;
      },
      onCode: (code) => {
        if (active()) progress(environmentId, { state: "pending", code });
      },
    });
    if (active()) progress(environmentId);
  } catch (error) {
    if (!active()) return;
    const message =
      error instanceof Error && error.message
        ? error.message
        : m(msg("Offline. Check Tailscale on both computers and try again."));
    progress(environmentId, { state: "failed", message });
    throw new Error(message, { cause: error });
  } finally {
    if (pending.get(environmentId) === controller) pending.delete(environmentId);
  }
}

export function usePatchyDirectory() {
  return { ...useSnapshot(), refresh, publish, setPrimary, connect, cancel };
}

export function PatchyDirectoryHost() {
  const id = usePrimaryEnvironmentId();
  const rawLabel = useEnvironmentIdentities().find((c) => c.environmentId === id)?.label;
  const label = rawLabel && patchyComputerLabel(rawLabel);
  const status = usePatchyStatus();
  const generation = status?.generation;
  const session = status?.directorySession;
  const connected = status?.connected;
  const network = useEnvironmentQuery(
    isElectron && connected && session ? desktopNetworkAccessStateAtom : null,
  ).data;
  const serveDisabled = network?.serverExposureState.tailscaleServeEnabled === false;
  const endpoint = network?.advertisedEndpoints.find(isTailscaleHttpsEndpoint);
  const origin = endpoint?.status === "available" ? URL.parse(endpoint.httpBaseUrl)?.origin : null;
  const url = isComputerUrl(origin) ? origin : null;
  const directory = useSnapshot((s) => (s.state === "ready" ? s.directory : null));
  const published = directory?.hosts.find((h) => h.environmentId === id);
  const { assistants } = useAssistants(published ? id : null);
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- mirror the desktop bridge and the local environment descriptor
  useEffect(() => {
    useSnapshot.setState({ local: id && label ? { environmentId: id, label, url } : null });
  }, [id, label, url]);
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- the server owns sign-in, including expiry and sign-outs in another window
  useEffect(() => {
    if (!id || generation === undefined) return;
    if (
      current?.environmentId === id &&
      current.generation === generation &&
      current.session === session &&
      connected
    )
      return;
    const previous = cached();
    const directory =
      connected && session && previous?.session === session ? previous.directory : null;
    for (const controller of pending.values()) controller.abort();
    pending.clear();
    if (!directory) remember(undefined, null);
    // Generation is process-local. Only the persisted sign-in identifies the owner's routes.
    if (!current || current.session !== session || !connected) {
      cleanup = cleanup
        .catch(() => undefined)
        .then(() => clearRoutes(connected ? session : undefined));
      void cleanup.catch(() => {
        if (current && current.session === session) useSnapshot.setState({ state: "offline" });
      });
    }
    current = connected ? { environmentId: id, generation, session } : null;
    useSnapshot.setState({
      state: connected ? "loading" : "signedOut",
      directory,
      requests: new Map(),
    });
    if (current) refresh();
  }, [id, generation, session, connected]);
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- refresh Cloud metadata when the window reconnects or regains focus
  useEffect(() => {
    if (!connected) return;
    window.addEventListener("online", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("online", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [connected]);
  // Only maintain a listing the person already shared. Never republish from an offline cache.
  const attempted = useRef<string | null>(null);
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- keep the published Cloud listing in step with local assistants and Tailscale
  useEffect(() => {
    if (
      !published ||
      !label ||
      !assistants ||
      !current ||
      !directory ||
      useSnapshot.getState().directory !== directory
    )
      return;
    const live = assistants
      .filter((a) => a.archivedAt === null)
      .slice(0, 64)
      .map(({ id, name }) => ({ id, name }));
    const address = serveDisabled ? null : (url ?? published.url);
    if (
      published.label === label &&
      published.url === address &&
      JSON.stringify(live) === JSON.stringify(published.assistants)
    )
      return;
    const key = JSON.stringify([session, published, label, address, live]);
    if (attempted.current === key) return;
    attempted.current = key;
    void update({ _tag: "publish", url: address }, directory).catch(() => {
      attempted.current = null;
    });
  }, [published, label, url, assistants, directory, session, serveDisabled]);
  return null;
}
