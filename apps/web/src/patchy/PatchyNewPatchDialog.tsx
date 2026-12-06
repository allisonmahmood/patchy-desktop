// Patchy prototype: New patch (requestNewPatch, from the sidebar and the palette). Makes the patch's
// project, an empty folder through the base's projects.createNew, and opens a conversation in it.
// While the app provides no `patchy` command to build with, it says so in one line instead.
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
import { usePrimaryEnvironmentId } from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";

import { recheckBuilding, setUpBuilding } from "./patchySignIn";
import { actionLabel, buildingLine } from "./patchySignIn.logic";
import { usePatchyStatus } from "./patchyState";

const useNewPatchRequest = create<{ readonly open: boolean }>(() => ({ open: false }));

export function requestNewPatch() {
  useNewPatchRequest.setState({ open: true });
}

const close = () => useNewPatchRequest.setState({ open: false });

/** Patch names need three letters or digits; init falls back to "my-patch" otherwise. */
const nameIsUsable = (name: string) => name.replace(/[^a-z0-9]/gi, "").length >= 3;

export function PatchyNewPatchDialogHost() {
  const open = useNewPatchRequest((state) => state.open);
  return open ? <PatchyNewPatchDialog /> : null;
}

function PatchyNewPatchDialog() {
  const building = usePatchyStatus()?.building.state === "ready";
  // A login Patchy ended since launch still says ready: asked once, and opened once the pushed
  // status agrees with the answer, so it opens on Reconnect instead of the form.
  const [answer, setAnswer] = useState<string | null | undefined>(undefined);
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- whether the login still works is Patchy's answer
  useEffect(() => {
    void recheckBuilding().then(setAnswer);
  }, []);
  if (building && (answer === undefined || (answer !== null && answer !== "ready"))) return null;
  return building ? <NewPatchForm /> : <BuildingNotSetUp />;
}

/** Building isn't ready: its own line, and its way out (Finish setting up, Reconnect, Try again). */
function BuildingNotSetUp() {
  const status = usePatchyStatus();
  const line = status === null ? null : buildingLine(status);
  const action = line?.action === "signOut" ? null : (line?.action ?? null);
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : close())}>
      <DialogPopup className="sm:max-w-sm" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>New patch</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <p className="text-sm text-muted-foreground">
            {line?.text ?? "Building patches from the app isn't set up yet."}
          </p>
        </DialogPanel>
        <DialogFooter>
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
            Close
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function NewPatchForm() {
  const environmentId = usePrimaryEnvironmentId();
  const createNew = useAtomCommand(projectEnvironment.createNew, { reportFailure: false });
  const { handleNewThread } = useHandleNewThread();
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const canCreate = environmentId !== null && nameIsUsable(name) && !creating;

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
          title: "Could not make the patch",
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
            <DialogTitle>New patch</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <Input
              autoFocus
              aria-label="Patch name"
              placeholder="Name"
              value={name}
              disabled={creating}
              onChange={(event) => setName(event.currentTarget.value)}
            />
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={close} disabled={creating}>
              Cancel
            </Button>
            <Button type="submit" disabled={!canCreate}>
              Create
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
