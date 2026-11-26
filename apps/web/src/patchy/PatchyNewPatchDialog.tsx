// Patchy prototype: New patch. Asks for a name, makes the patch's project (an empty folder in the
// projects folder, through the base app's projects.createNew) and opens a new conversation in it.
// Opened from the sidebar's New patch button and the command palette (requestNewPatch).
import { scopeProjectRef } from "@patchy-desktop/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@patchy-desktop/client-runtime/state/runtime";
import { useState } from "react";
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
