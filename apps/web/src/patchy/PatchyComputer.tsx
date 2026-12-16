import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@patchy-desktop/contracts";
import { useGT } from "gt-react";
import { UnplugIcon } from "lucide-react";
import { useState } from "react";

import { EnvironmentMachineIcon } from "~/components/EnvironmentMachineIcon";
import { AddEnvironmentDialog } from "~/components/settings/AddEnvironmentDialog";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import {
  useEnvironmentIdentities,
  useEnvironmentMachines,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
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

export function ComputerHint({
  environmentId,
  discovered,
}: {
  readonly environmentId: EnvironmentId;
  readonly discovered?: string | undefined;
}) {
  const gt = useGT();
  const computers = useComputerChoices();
  const machine = useEnvironmentMachines().get(environmentId);
  const computer = useAtomValue(environmentSummaries.environmentsAtom, (entries) =>
    entries.find((c) => c.environmentId === environmentId),
  );
  if (computers.length < 2 && !discovered) return null;
  const name =
    computers.find((entry) => entry.environmentId === environmentId)?.label ??
    computer?.environmentLabel ??
    discovered;
  if (!name) return null;
  const connected = computer?.connectionState === "connected";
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
export function PairComputer() {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const primary = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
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
