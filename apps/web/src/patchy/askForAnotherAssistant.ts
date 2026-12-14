// Patchy prototype: the "+" beside Assistants in the sidebar. No form: it opens the first
// assistant's conversation and sends the request there as the person's own message, and that
// assistant's bundled skill (Make another assistant) asks its few questions and proposes one.
import { msg } from "gt-react";
import { m } from "~/i18n/messages";
import { scopeThreadRef } from "@patchy-desktop/client-runtime/environment";

import { toastManager } from "~/components/ui/toast";
import { useComposerDraftStore } from "~/composerDraftStore";
import { newMessageId } from "~/lib/utils";
import type { Assistant } from "@patchy-desktop/contracts";
import { readThreadShell } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";

import { useOpenThread } from "./openAssistant";
import type { Hosted } from "./patchyComputers";

/** What the "+" says for the person, in the first assistant's conversation. */
const ANOTHER_ASSISTANT_REQUEST = "I'd like another assistant.";

/** Never send the request to another host if this one's assistant is missing. */
export function useAskForAnotherAssistant() {
  const openThread = useOpenThread();
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  return (first: Hosted<Assistant>) => {
    const { environmentId, threadId } = first;
    if (threadId === null) return;
    openThread(environmentId, threadId);
    const ref = scopeThreadRef(environmentId, threadId);
    const shell = readThreadShell(ref);
    if (shell === null) return;
    // A model the person picked in that conversation's composer goes with it, as with a typed one.
    const draft = useComposerDraftStore.getState().getComposerDraft(ref);
    const picked =
      draft?.modelSelectionExplicit === true && draft.activeProvider !== null
        ? draft.modelSelectionByProvider[draft.activeProvider]
        : undefined;
    // Queued behind a turn still going, so it never steers into one.
    void startTurn({
      environmentId,
      input: {
        threadId,
        message: {
          messageId: newMessageId(),
          role: "user",
          text: ANOTHER_ASSISTANT_REQUEST,
          attachments: [],
        },
        ...(picked === undefined ? {} : { modelSelection: picked }),
        runtimeMode: shell.runtimeMode,
        interactionMode: shell.interactionMode,
        dispatchMode: "queue",
        createdAt: new Date().toISOString(),
      },
    }).then((result) => {
      if (result._tag === "Failure") {
        toastManager.add({ type: "error", title: m(msg`Couldn't ask ${{ name: first.name }}`) });
      }
    });
  };
}
