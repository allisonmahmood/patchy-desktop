// Patchy prototype: New patch (requestNewPatch, from the sidebar and the palette). Makes the patch's
// project, an empty folder through the base's projects.createNew, and opens a conversation in it.
// Until building is ready (asked of Patchy as it opens), it says so in one line instead.
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import { ComputerHint } from "./PatchyComputer";
import { PatchyRemoteAccount } from "./PatchyRemoteAccount";
import { T, useGT } from "gt-react";
import { scopeProjectRef } from "@patchy-desktop/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@patchy-desktop/client-runtime/state/runtime";
import { useEffect, useState } from "react";
import { create } from "zustand";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { toastManager } from "~/components/ui/toast";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { waitForProject } from "~/state/entities";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";

import { recheckBuilding, setUpBuilding } from "./patchySignIn";
import {
  actionLabel,
  buildingLine,
  type NewPatchCheck,
  newPatchView,
  type PatchyAction,
} from "./patchySignIn.logic";
import { readPatchyStatus, usePatchyStatus, useWorkComputer } from "./patchyState";

const useNewPatchRequest = create<{ readonly open: boolean }>(() => ({ open: false }));

export function requestNewPatch() {
  useNewPatchRequest.setState({ open: true });
}

const close = () => useNewPatchRequest.setState({ open: false });

/** Patch names need three letters or digits; init falls back to "my-patch" otherwise. */
const nameIsUsable = (name: string) => name.replace(/[^a-z0-9]/gi, "").length >= 3;

export function PatchyNewPatchDialogHost() {
  const open = useNewPatchRequest((state) => state.open);
  const selected = useWorkComputer();
  return open ? <NewPatchRequest selected={selected} /> : null;
}

// A settings change or disconnect during verification must not redirect a create.
function NewPatchRequest({ selected }: { readonly selected: EnvironmentId | null }) {
  const gt = useGT();
  const [host] = useState(selected);
  const connected = useConnectedEnvironmentIds();
  return host && connected.includes(host) ? (
    <PatchyNewPatchDialog environmentId={host} />
  ) : (
    <NotYet
      text={gt`Your computer for new patches is offline. Choose another in Settings → General → Patchy.`}
    />
  );
}

/** Asks Patchy whether building still works, and hands over its answer with the pushed state then. */
function askPatchy(environmentId: EnvironmentId, done: (check: NewPatchCheck) => void) {
  void recheckBuilding(environmentId).then((building) =>
    done({ building, beside: readPatchyStatus(environmentId)?.building.state }),
  );
}

/**
 * A login Patchy ended since launch still says ready, so opening asks Patchy once (`newPatchView`),
 * with a line while it does. The form shows only once building is ready.
 */
function PatchyNewPatchDialog({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const primary = usePrimaryEnvironmentId();
  const status = usePatchyStatus(environmentId);
  const [check, setCheck] = useState<NewPatchCheck | undefined>(undefined);
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- whether the login still works is Patchy's answer
  useEffect(() => askPatchy(environmentId, setCheck), [environmentId]);
  const view = newPatchView(check, status?.building ?? null);
  if (view === "form") return <NewPatchForm environmentId={environmentId} />;
  if (view === "checking") return <NotYet text={gt`Checking this computer can build…`} />;
  if (view === "failed") {
    const again = () => {
      setCheck(undefined);
      askPatchy(environmentId, setCheck);
    };
    return <NotYet text={gt`Couldn't check this computer can build.`} again={again} />;
  }
  if (environmentId !== primary) return <NotYet text={undefined} remote={environmentId} />;
  const line = status === null ? null : buildingLine({ ...status, building: view });
  return <NotYet text={line?.text} action={line?.action === "signOut" ? null : line?.action} />;
}

/** Building isn't ready, or is being checked: one line, and its way out when it has one. */
function NotYet(props: {
  readonly remote?: EnvironmentId;
  readonly text: string | undefined;
  readonly action?: PatchyAction | null | undefined;
  readonly again?: () => void;
}) {
  const gt = useGT();
  const action = props.action ?? null;
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : close())}>
      <DialogPopup className="sm:max-w-sm" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>
            <T>New patch</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {props.remote ? (
            <PatchyRemoteAccount environmentId={props.remote} />
          ) : (
            <p className="text-sm text-muted-foreground">
              {props.text ?? gt`Building patches from the app isn't set up yet.`}
            </p>
          )}
        </DialogPanel>
        <DialogFooter>
          {props.again === undefined ? null : (
            <Button type="button" variant="outline" onClick={props.again}>
              <T>Try again</T>
            </Button>
          )}
          {action === null ? null : (
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                close();
                void setUpBuilding("page");
              }}
            >
              {actionLabel[action]}
            </Button>
          )}
          <Button type="button" onClick={close}>
            <T>Close</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function NewPatchForm({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const createNew = useAtomCommand(projectEnvironment.createNew, { reportFailure: false });
  const { handleNewThread } = useHandleNewThread();
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const canCreate = nameIsUsable(name) && !creating;

  const create = async () => {
    if (!canCreate) return;
    setCreating(true);
    const result = await createNew({ environmentId, input: { name: name.trim() } });
    if (result._tag === "Failure") {
      setCreating(false);
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt`Could not make the patch`,
          description: error instanceof Error ? error.message : undefined,
        });
      }
      return;
    }
    const projectRef = scopeProjectRef(environmentId, result.value.projectId);
    // Drafts are keyed by the stored project, so wait for it to reach this client.
    await waitForProject(projectRef).catch(() => null);
    close();
    await handleNewThread(projectRef);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !creating) close();
      }}
    >
      <DialogPopup className="sm:max-w-sm" showCloseButton={false}>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>New patch</T> <ComputerHint environmentId={environmentId} />
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <Input
              autoFocus
              aria-label={gt`Patch name`}
              placeholder={gt`Name`}
              value={name}
              disabled={creating}
              onChange={(event) => setName(event.currentTarget.value)}
            />
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={close} disabled={creating}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={!canCreate}>
              <T>Create</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
