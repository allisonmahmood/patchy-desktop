import { useAtomValue } from "@effect/atom-react";
import { availableScratchWorkspaceRoot } from "@patchy-desktop/client-runtime/operations/projects";
import { AuthOrchestrationOperateScope } from "@patchy-desktop/contracts/auth";
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { UnplugIcon } from "lucide-react";
import { useState } from "react";

import { updateClientSettings } from "~/hooks/useSettings";
import { EnvironmentMachineIcon } from "~/components/EnvironmentMachineIcon";
import { AddEnvironmentDialog } from "~/components/settings/AddEnvironmentDialog";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import {
  useEnvironmentIdentities,
  useEnvironmentMachines,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { useEnvironmentsWithScope } from "~/state/session";
import { environmentSummaries } from "~/state/presentation";

// Two independently paired hosts can share a name (or be two instances on one computer).
// Disambiguate only when choosing a host or inspecting its icon.
export function useComputerChoices() {
  const gt = useGT();
  const primary = usePrimaryEnvironmentId();
  const computers = useEnvironmentIdentities();
  return computers.map((computer) => {
    const { environmentId, label } = computer;
    const matches = computers.filter((other) => other.label === label);
    if (matches.length < 2) return computer;
    if (environmentId === primary) return { environmentId, label: gt`This computer` };
    return matches.some(
      (other) => other.environmentId !== environmentId && other.environmentId !== primary,
    )
      ? { environmentId, label: `${label} · ${environmentId.slice(-6)}` }
      : computer;
  });
}

export function ComputerHint({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const computers = useComputerChoices();
  const machine = useEnvironmentMachines().get(environmentId);
  const computer = useAtomValue(environmentSummaries.environmentsAtom, (entries) =>
    entries.find((c) => c.environmentId === environmentId),
  );
  if (computers.length < 2 || !computer) return null;
  const name =
    computers.find((entry) => entry.environmentId === environmentId)?.label ??
    computer.environmentLabel;
  const connected = computer.connectionState === "connected";
  const label = connected ? name : gt`${{ name }} is offline`;
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <span className="shrink-0 text-sidebar-muted-foreground" aria-label={label} role="img" />
      }
    >
      {connected ? (
        <EnvironmentMachineIcon aria-hidden kind={machine ?? "server"} className="size-3.5" />
      ) : (
        <UnplugIcon aria-hidden className="size-3.5" />
      )}
    </SharedTooltipTrigger>
  );
}

// The same pairing dialog as Settings, including its SSH and local-network routes. A controller
// can finish onboarding without installing a provider or naming a local assistant.
export function PairComputer({ onDone }: { readonly onDone: () => Promise<boolean> }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const primary = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const labels = useComputerChoices();
  const canOperate = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const choices = environments.filter(
    (host) =>
      host.environmentId !== primary &&
      canOperate.has(host.environmentId) &&
      availableScratchWorkspaceRoot(host.connection.phase, host.serverConfig) !== null,
  );
  const choose = async (environmentId: EnvironmentId) => {
    await updateClientSettings({ patchyWorkComputer: environmentId });
    await onDone();
  };
  if (!open && choices.length > 1)
    return (
      <Menu>
        <MenuTrigger render={<Button variant="outline" size="sm" />}>
          <T>Use connected computers</T>
        </MenuTrigger>
        <MenuPopup>
          {choices.map((host) => (
            <MenuItem key={host.environmentId} onClick={() => void choose(host.environmentId)}>
              {labels.find((entry) => entry.environmentId === host.environmentId)?.label ??
                host.label}
            </MenuItem>
          ))}
        </MenuPopup>
      </Menu>
    );
  const remote = choices[0];
  if (remote && !open)
    return (
      <Button variant="outline" size="sm" onClick={() => void choose(remote.environmentId)}>
        <T>Use connected computers</T>
      </Button>
    );
  return (
    <AddEnvironmentDialog
      triggerLabel={gt`Pair a computer`}
      open={open}
      onOpenChange={setOpen}
      routeTarget={null}
      error={error}
      onErrorChange={setError}
      savedEnvironments={environments.filter((e) => e.environmentId !== primary)}
    />
  );
}
