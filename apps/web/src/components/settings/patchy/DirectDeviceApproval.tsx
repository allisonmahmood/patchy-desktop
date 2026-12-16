import {
  AuthAdministrativeClientScopes,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthGrantScopes,
  type AuthPairingLink,
  type EnvironmentId,
  sessionGrantsScope,
} from "@patchy-desktop/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { useNowSecond } from "~/hooks/useNowSecond";
import { authEnvironment } from "~/state/auth";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentSessionState } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { DialogWindow } from "../../DialogWindow";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Radio, RadioGroup } from "../../ui/radio-group";
import { PairingScopePicker } from "./PairingScopePicker";

const runAgents = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope] as const;

export function DirectDeviceApproval({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const access = useEnvironmentQuery(authEnvironment.accessChanges({ environmentId, input: null }));
  const requests =
    access.data?.type === "snapshot"
      ? access.data.payload.pairingLinks.filter((link) => link.directVerificationCode)
      : [];
  return requests.length ? <Waiting environmentId={environmentId} requests={requests} /> : null;
}

// Keep the oldest live request in place while the host decides, even as new requests arrive.
function Waiting({
  environmentId,
  requests,
}: {
  readonly environmentId: EnvironmentId;
  readonly requests: ReadonlyArray<AuthPairingLink>;
}) {
  const now = useNowSecond();
  const request = requests
    .filter((link) => link.expiresAt.epochMilliseconds > now)
    .toSorted((a, b) => a.createdAt.epochMilliseconds - b.createdAt.epochMilliseconds)[0];
  return request ? (
    <Approval key={request.id} environmentId={environmentId} request={request} />
  ) : null;
}

function Approval({
  environmentId,
  request,
}: {
  readonly environmentId: EnvironmentId;
  readonly request: AuthPairingLink;
}) {
  const gt = useGT();
  const session = useEnvironmentSessionState(environmentId);
  const allowed = AuthAdministrativeClientScopes.filter(
    (scope) => session.data && sessionGrantsScope(session.data, scope),
  );
  const approve = useAtomCommand(authEnvironment.approveConnectDevice);
  const deny = useAtomCommand(authEnvironment.revokePairingLink);
  const [choice, setChoice] = useState<"agents" | "full" | "custom">("agents");
  const [custom, setCustom] = useState<AuthGrantScopes>([]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const device = request.label ?? gt`this computer`;
  const selected =
    choice === "agents" ? runAgents : choice === "full" ? AuthAdministrativeClientScopes : custom;
  const canApprove = selected.length > 0 && selected.every((scope) => allowed.includes(scope));
  const decide = async (grant: boolean) => {
    if (busy || (grant && !canApprove)) return;
    setBusy(true);
    setFailed(false);
    const result = grant
      ? await approve({
          environmentId,
          input: { pairingLinkId: request.id, directScopes: selected },
        })
      : await deny({ environmentId, input: { id: request.id } });
    if (result._tag === "Failure" || ("approved" in result.value && !result.value.approved)) {
      setBusy(false);
      setFailed(true);
    }
  };
  const decline = () => void decide(false);
  return (
    <DialogWindow onWindowClosed={decline}>
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) decline();
        }}
      >
        <DialogPopup className="sm:max-w-md" showCloseButton={false} bottomStickOnMobile={false}>
          <DialogHeader>
            <DialogTitle className="break-words">{gt`Allow ${{ device }} to connect?`}</DialogTitle>
            <DialogDescription>
              <T>Approve only if the codes match.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="rounded-lg bg-muted py-3 text-center font-mono text-2xl font-semibold tracking-widest">
              {request.directVerificationCode}
            </div>
            <RadioGroup
              aria-label={gt`Permissions`}
              disabled={busy}
              value={choice}
              onValueChange={(value) => {
                if (value === "agents" || value === "full" || value === "custom") setChoice(value);
              }}
            >
              <div className="divide-y divide-border rounded-lg border">
                {[
                  {
                    value: "agents",
                    title: gt`Run agents`,
                    detail: gt`Can read conversations, run agents, and schedule tasks.`,
                  },
                  {
                    value: "full",
                    title: gt`Full control`,
                    detail: gt`Can also use terminals, edit files, delete assistants, sign you out, and manage access.`,
                  },
                  { value: "custom", title: gt`Custom`, detail: null },
                ].map(({ value, title, detail }) => (
                  <label
                    key={value}
                    className="flex cursor-pointer items-start gap-3 p-3 hover:bg-muted/40"
                  >
                    <Radio value={value} className="mt-0.5" />
                    <span className="text-sm font-medium">
                      {title}
                      {detail ? (
                        <span className="mt-0.5 block text-xs font-normal text-muted-foreground">
                          {detail}
                        </span>
                      ) : null}
                    </span>
                  </label>
                ))}
              </div>
            </RadioGroup>
            {choice === "custom" ? (
              <PairingScopePicker
                delegatableScopes={allowed}
                pairingScopes={custom}
                disabled={busy}
                onChange={setCustom}
              />
            ) : null}
            {failed ? (
              <p role="alert" className="text-sm text-destructive">
                <T>Couldn’t save your decision. Try again.</T>
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter variant="bare">
            <Button variant="outline" disabled={busy} onClick={decline}>
              <T>Deny</T>
            </Button>
            <Button disabled={busy || !canApprove} onClick={() => void decide(true)}>
              <span className="truncate">{gt`Approve ${{ device }}`}</span>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </DialogWindow>
  );
}
