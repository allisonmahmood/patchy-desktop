import {
  runAtomCommand,
  squashAtomCommandFailure,
} from "@patchy-desktop/client-runtime/state/runtime";
import {
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthTerminalOperateScope,
  type EnvironmentId,
  type PatchyStatus,
} from "@patchy-desktop/contracts";
import { mSource as m, msg, useGT } from "gt-react";
import { useState } from "react";
import { create } from "zustand";

import { SettingsRow } from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { ensureLocalApi } from "~/localApi";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useEnvironment } from "~/state/environments";
import { canForwardPorts } from "~/state/portForwards";
import { useEnvironmentScope } from "~/state/session";

import {
  connectRemoteCallback,
  localDevelopmentHostError,
  remotePageAllowed,
  watchRemoteAttempt,
} from "./patchyRemoteSignIn";
import { useComputerChoices } from "./PatchyComputer";
import { setUpBuilding } from "./patchySignIn";
import { actionLabel, buildingLine, patchyLine } from "./patchySignIn.logic";
import {
  patchyCancelSignIn,
  patchyListPatchesNow,
  patchySignIn,
  patchySignOut,
  patchyStatusSubscription,
  usePatchyStatus,
} from "./patchyState";

interface Pending {
  readonly attempt: number;
  readonly open: () => Promise<void>;
  readonly cancel: () => Promise<void>;
}

// Keep a browser sign-in alive across navigation. Only the window that started an attempt can reopen its page.
const usePending = create<ReadonlyMap<EnvironmentId, Pending>>(() => new Map());

async function openBrowser(url: string) {
  await ensureLocalApi()
    .shell.openExternal(url)
    .catch(() => {
      throw new Error(m(msg("Couldn't open your browser.")));
    });
}

async function start(environmentId: EnvironmentId, status: PatchyStatus) {
  const bridge = window.desktopBridge?.preview;
  if (!bridge || usePending.getState().has(environmentId)) return;
  const result = await runAtomCommand(
    appAtomRegistry,
    patchySignIn,
    { environmentId, input: { remote: true } },
    { reportFailure: false },
  );
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  const { attempt, authorizeUrl } = result.value;
  const cancel = async () => {
    await runAtomCommand(appAtomRegistry, patchyCancelSignIn, {
      environmentId,
      input: { attempt },
    });
  };
  const release = await connectRemoteCallback(
    bridge,
    environmentId,
    status.instanceUrl,
    result.value,
  ).catch(async (error: unknown) => {
    await cancel();
    if (error === localDevelopmentHostError) throw error;
    throw new Error(m(msg("Couldn't connect the sign-in page to this computer. Try again.")));
  });

  const ended = watchRemoteAttempt(attempt, status.generation);
  const atom = patchyStatusSubscription({ environmentId, input: {} });
  const changed = () => {
    const current = appAtomRegistry.get(atom);
    if (current._tag === "Success" && ended(current.value)) finish();
  };
  const unsubscribe = appAtomRegistry.subscribe(atom, changed);
  // A lost connection can keep the final status from arriving. Bound the forward to consent's life.
  const expiry = window.setTimeout(finish, 10 * 60_000);
  window.addEventListener("pagehide", finish);
  let closed = false;
  function finish() {
    if (closed) return;
    closed = true;
    window.clearTimeout(expiry);
    window.removeEventListener("pagehide", finish);
    unsubscribe();
    void release().catch(() => undefined);
    usePending.setState((pending) => {
      if (pending.get(environmentId)?.attempt !== attempt) return pending;
      const next = new Map(pending);
      next.delete(environmentId);
      return next;
    }, true);
  }
  const pending = {
    attempt,
    open: () => openBrowser(authorizeUrl),
    cancel: async () => {
      finish();
      await cancel();
    },
  };
  usePending.setState((current) => new Map(current).set(environmentId, pending), true);
  changed();
  if (closed) return;
  try {
    await pending.open();
  } catch (error) {
    await pending.cancel();
    throw error;
  }
}

/** A sign-in on the selected host never uses or changes this window's account. */
export function PatchyRemoteAccount({
  environmentId,
  allowSignOut = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly allowSignOut?: boolean;
}) {
  const gt = useGT();
  const host = useEnvironment(environmentId);
  const label = useComputerChoices().find((entry) => entry.environmentId === environmentId)?.label;
  const status = usePatchyStatus(environmentId);
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canTunnel = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const active = usePending((pending) => pending.get(environmentId));
  const [busy, setBusy] = useState(false);
  if (!host) return null;
  if (host.connection.phase !== "connected" || !status) {
    return (
      <SettingsRow
        title={label ?? host.label}
        description={host.connection.phase === "connected" ? gt`Checking Patchy…` : gt`Offline`}
      />
    );
  }
  const line = patchyLine(status, null);
  const building = buildingLine(status);
  const approval = status.building.approval;
  const button = (label: string, click: () => Promise<unknown>) => (
    <Button
      size="xs"
      variant="outline"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          await click();
        } catch (error) {
          toastManager.add({
            type: "error",
            title: error instanceof Error ? error.message : gt`Patchy didn't respond.`,
          });
        }
        setBusy(false);
      }}
    >
      {label}
    </Button>
  );
  const signOut = () =>
    runAtomCommand(appAtomRegistry, patchySignOut, { environmentId, input: {} });
  const needsSignIn = line.action === "signIn" || line.action === "reconnect";
  const canSignIn = canTunnel && canForwardPorts(host);
  const waiting =
    active && status.signingIn && (status.signInAttempt ?? active.attempt) === active.attempt;
  const remoteAttempt = status.signingIn ? status.signInAttempt : undefined;
  const description = waiting
    ? gt`Sign-in continues in your browser.`
    : needsSignIn && canManage && !canSignIn
      ? gt`Sign in using Patchy Desktop with port forwarding enabled.`
      : line.text;
  const finishBuilding = async () => {
    if (!approval) return setUpBuilding("inline", environmentId);
    if (!remotePageAllowed(approval.verificationUrl, status.instanceUrl)) {
      throw new Error(gt`Couldn't open the approval page.`);
    }
    await openBrowser(approval.verificationUrl);
  };
  return (
    <>
      <SettingsRow
        title={label ?? host.label}
        description={description}
        control={
          <div className="flex gap-2">
            {canRead &&
              line.action === "retry" &&
              button(actionLabel.retry, () =>
                runAtomCommand(appAtomRegistry, patchyListPatchesNow, {
                  environmentId,
                  input: { refresh: true },
                }),
              )}
            {canManage && (
              <>
                {waiting ? (
                  <>
                    {button(actionLabel.openBrowserAgain, active.open)}
                    {button(actionLabel.cancelSignIn, active.cancel)}
                  </>
                ) : remoteAttempt !== undefined ? (
                  button(actionLabel.cancelSignIn, () =>
                    runAtomCommand(appAtomRegistry, patchyCancelSignIn, {
                      environmentId,
                      input: { attempt: remoteAttempt },
                    }),
                  )
                ) : null}
                {needsSignIn &&
                  canSignIn &&
                  line.action &&
                  button(actionLabel[line.action], () => start(environmentId, status))}
                {line.action === "retrySignOut" && button(actionLabel.retrySignOut, signOut)}
                {allowSignOut &&
                  status.connected &&
                  !status.signingIn &&
                  button(actionLabel.signOut, signOut)}
              </>
            )}
          </div>
        }
      />
      {building && !building.ok && !status.signingIn ? (
        <SettingsRow
          title={gt`Building`}
          description={building.text}
          control={
            canManage &&
            building.action &&
            building.action !== "signOut" &&
            button(actionLabel[building.action], finishBuilding)
          }
        />
      ) : null}
    </>
  );
}
