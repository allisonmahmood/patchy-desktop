import type { Assistant, EnvironmentId, PatchyDirectory } from "@patchy-desktop/contracts";

import type { usePatchyDirectory } from "./patchyDirectory";

// Only an authoritative empty directory can suggest creating a first assistant.
// Failed discovery must never imply that the account has no computers.
export function setupAction(
  state: ReturnType<typeof usePatchyDirectory>["state"],
  directory: PatchyDirectory | null,
  hasLocalAssistant: boolean,
) {
  return !hasLocalAssistant &&
    (state === "signedOut" ||
      (state === "ready" && directory?.hosts.length === 0 && !directory.primary))
    ? "create"
    : "local";
}

type Host = PatchyDirectory["hosts"][number];
type Computer = Pick<Host, "environmentId" | "label">;
type AssistantRow = Pick<Assistant, "id" | "name" | "threadId" | "isDefault" | "archivedAt"> & {
  readonly environmentId: EnvironmentId;
};

/** Keep saved routes even when the host stops publishing or the directory is unreachable. */
export function computerList(
  directory: PatchyDirectory | null,
  local: Computer,
  saved: readonly Computer[],
  assistants: readonly AssistantRow[],
) {
  const hosts = new Map(directory?.hosts.map((host) => [host.environmentId, host]));
  const computers = new Map<EnvironmentId, Computer>(hosts);
  for (const computer of saved) computers.set(computer.environmentId, computer);
  computers.set(local.environmentId, local);
  const primary = directory?.primary?.environmentId;
  const rank = (id: EnvironmentId) => (id === local.environmentId ? 2 : id === primary ? 0 : 1);
  return Array.from(computers.values(), ({ environmentId, label }) => {
    const host = hosts.get(environmentId);
    const known = assistants.filter(
      (assistant) => assistant.environmentId === environmentId && assistant.archivedAt === null,
    );
    return {
      environmentId,
      label: [...computers.values()].some(
        (c) => c.environmentId !== environmentId && c.label === label,
      )
        ? `${label} · ${environmentId.slice(-6)}`
        : label,
      names: (known.length ? known : (host?.assistants ?? [])).map((a) => a.name),
      local: environmentId === local.environmentId,
      published: host !== undefined,
      paired: saved.some((computer) => computer.environmentId === environmentId),
      url: host?.url ?? null,
    };
  }).sort((a, b) => rank(a.environmentId) - rank(b.environmentId));
}

export type ComputerRow = ReturnType<typeof computerList>[number];

export function automaticConnection(
  rows: readonly ComputerRow[],
  primary: PatchyDirectory["primary"],
) {
  const main = rows.find((row) => row.environmentId === primary?.environmentId);
  return main && !main.local && !main.paired && main.url ? main.environmentId : null;
}

// A saved null explicitly chooses this computer. Only a fresh install has no preference.
export function initialWorkComputer(
  settings: {
    readonly onboardingCompletedAt: string | null;
    readonly patchyWorkComputer?: EnvironmentId | null;
  },
  usable: readonly EnvironmentId[],
  primary: PatchyDirectory["primary"],
  choice?: EnvironmentId,
) {
  if (settings.onboardingCompletedAt !== null || settings.patchyWorkComputer !== undefined)
    return null;
  const host = choice ?? primary?.environmentId;
  return host && usable.includes(host) ? host : null;
}

/** One pinned row, including when a new controller has never loaded this host's index. */
export function sidebarRows(
  assistants: readonly AssistantRow[],
  directory: PatchyDirectory | null,
) {
  const live = assistants.filter((a) => a.archivedAt === null);
  const main = directory?.primary;
  if (!main) return live;
  const host = directory.hosts.find((h) => h.environmentId === main.environmentId);
  const published = host?.assistants.find((a) => a.id === main.assistantId);
  const cached = assistants.find(
    (a) => a.environmentId === main.environmentId && a.id === main.assistantId,
  );
  const pinned =
    cached ??
    (published && {
      ...published,
      environmentId: main.environmentId,
      threadId: null,
      archivedAt: null,
      isDefault: false,
    });
  if (!pinned || pinned.archivedAt !== null) return live;
  return [pinned, ...live.filter((a) => a !== pinned)];
}
