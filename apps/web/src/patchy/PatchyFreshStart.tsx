// Patchy prototype: an assistant's fresh starts on its screens. The line where its conversation
// started fresh and why (a timeline row, PatchyRunCards.tsx); Start fresh in the header's menu, with
// the composer banner that says what it will do and takes it back; and, in its profile, how long its
// conversation sits quiet before it starts fresh by itself.
import { T, useGT } from "gt-react";
import { parseScopedThreadKey, scopeThreadRef } from "@patchy-desktop/client-runtime/environment";
import { squashAtomCommandFailure } from "@patchy-desktop/client-runtime/state/runtime";
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import type { Assistant, AssistantReset } from "@patchy-desktop/contracts/patchy";
import { EllipsisIcon, MessageSquareDashedIcon } from "lucide-react";
import { useState } from "react";

import type { ComposerBannerStackItem } from "~/components/chat/ComposerBannerStack";
import { TimelineSystemDivider } from "~/components/chat/TimelineSystemDivider";
import { Button } from "~/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "~/components/ui/menu";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { toastManager } from "~/components/ui/toast";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { useThreadShell } from "~/state/entities";
import type { Hosted } from "./patchyComputers";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

import { useOpenProfile } from "./openAssistant";
import {
  assistantResetsQuery,
  cancelAssistantFreshStart,
  startAssistantFresh,
  updateAssistant,
  useAssistants,
} from "./patchyAssistants";
import {
  canStartFresh,
  choiceFromKey,
  choiceKey,
  type FreshStartItem,
  freshStartLabel,
  idleResetChoices,
} from "./patchyUpkeep.logic";

const NO_RESETS: ReadonlyArray<AssistantReset> = [];

/** Where the assistant's conversation started fresh, by the message that did. */
export function useConversationResets(
  environmentId: EnvironmentId | null,
  assistant: Assistant | null,
): ReadonlyMap<string, AssistantReset> {
  const resets =
    useEnvironmentQuery(
      environmentId === null || assistant === null
        ? null
        : assistantResetsQuery({ environmentId, input: { id: assistant.id } }),
    ).data?.resets ?? NO_RESETS;
  return new Map(resets.map((reset) => [reset.messageId, reset]));
}

/**
 * One quiet line where the conversation started fresh. Everything above stays for the person; the
 * agent starts without it, keeping its instructions and memory, which the tooltip says.
 */
export function FreshStartDivider(props: { readonly item: FreshStartItem }) {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      render={<div />}
      label={gt`From here it starts without the messages above. It keeps its instructions and memory.`}
    >
      <TimelineSystemDivider label={freshStartLabel(props.item.reset)} />
    </SharedTooltipTrigger>
  );
}

const failureText = (result: Parameters<typeof squashAtomCommandFailure>[0]) => {
  const failure = squashAtomCommandFailure(result);
  return failure instanceof Error ? failure.message : undefined;
};

/**
 * The conversation header's menu: Start fresh while the conversation can (it has had a turn and
 * nothing runs or waits on the person) and isn't already set to, and the profile.
 */
export function AssistantConversationMenu(props: { readonly assistant: Hosted<Assistant> }) {
  const gt = useGT();
  const { assistant } = props;
  const { environmentId } = assistant;
  const { refresh } = useAssistants(environmentId);
  const openProfile = useOpenProfile();
  const start = useAtomCommand(startAssistantFresh, { reportFailure: false });
  const shell = useThreadShell(
    assistant.threadId === null ? null : scopeThreadRef(environmentId, assistant.threadId),
  );
  const offered =
    shell !== null &&
    assistant.archivedAt === null &&
    !assistant.freshStartArmed &&
    canStartFresh(shell.source);
  const startFresh = async () => {
    const result = await start({ environmentId, input: { id: assistant.id } });
    refresh();
    if (result._tag === "Failure") {
      const description = failureText(result);
      toastManager.add({
        type: "error",
        title: gt`Couldn't start fresh`,
        ...(description ? { description } : {}),
      });
    }
  };
  return (
    <Menu>
      <MenuTrigger
        render={<Button variant="ghost" size="icon-xs" aria-label={gt`Conversation menu`} />}
      >
        <EllipsisIcon />
      </MenuTrigger>
      <MenuPopup align="end">
        {offered ? (
          <MenuItem onClick={() => void startFresh()}>
            <T>Start fresh</T>
          </MenuItem>
        ) : null}
        <MenuItem onClick={() => openProfile(environmentId, assistant.id)}>
          <T>Profile</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

/**
 * Above the composer while the assistant's next message will start fresh: what that does, in one
 * line, and Cancel to take the ask back before sending. Shown in developer mode too, since the
 * ask holds there.
 */
export function useFreshStartBanner(threadKey: string | null): ComposerBannerStackItem | null {
  const gt = useGT();
  const environmentId =
    threadKey === null ? null : (parseScopedThreadKey(threadKey)?.environmentId ?? null);
  const { assistants, refresh } = useAssistants(environmentId);
  const cancel = useAtomCommand(cancelAssistantFreshStart, { reportFailure: false });
  const ref = threadKey === null ? null : parseScopedThreadKey(threadKey);
  const assistant =
    ref === null || ref.environmentId !== environmentId
      ? undefined
      : assistants?.find((entry) => entry.threadId === ref.threadId);
  if (environmentId === null || assistant === undefined || !assistant.freshStartArmed) return null;
  return {
    id: "patchy-fresh-start",
    variant: "default",
    icon: <MessageSquareDashedIcon />,
    title: gt`Your next message starts fresh`,
    description: gt`${{ assistant: assistant.name }} keeps its instructions and memory.`,
    // Cancel, not "Don't start fresh": a conversation past its quiet limit starts fresh anyway.
    dismissLabel: gt`Cancel`,
    onDismiss: () =>
      void cancel({ environmentId, input: { id: assistant.id } }).then((result) => {
        refresh();
        if (result._tag === "Failure") {
          toastManager.add({ type: "error", title: gt`Couldn't take it back` });
        }
      }),
  };
}

/** In its profile: how long its conversation sits quiet before a message starts fresh. */
export function IdleResetChoice(props: {
  readonly assistant: Assistant;
  readonly environmentId: EnvironmentId;
  readonly onChange: () => void;
}) {
  const gt = useGT();
  const { assistant, environmentId } = props;
  const update = useAtomCommand(updateAssistant, { reportFailure: false });
  // The pick shows at once; the server's answer replaces it.
  const [picked, setPicked] = useState<number | null | undefined>(undefined);
  const current = picked === undefined ? assistant.idleResetMinutes : picked;
  const choices = idleResetChoices(assistant.idleResetMinutes);
  const choose = async (idleResetMinutes: number | null) => {
    setPicked(idleResetMinutes);
    const result = await update({ environmentId, input: { id: assistant.id, idleResetMinutes } });
    props.onChange();
    setPicked(undefined);
    if (result._tag === "Failure") {
      const description = failureText(result);
      toastManager.add({
        type: "error",
        title: gt`Couldn't change when it starts fresh`,
        ...(description ? { description } : {}),
      });
    }
  };
  return (
    <ul className="flex flex-col rounded-lg border border-border bg-card text-sm">
      <li className="flex min-h-11 flex-wrap items-center gap-2.5 px-3 py-1.5">
        <span className="min-w-0 flex-1 truncate">
          <T>Starts fresh after</T>
        </span>
        <ToggleGroup
          aria-label={gt`Starts fresh after`}
          value={[choiceKey(current)]}
          onValueChange={(value) => {
            const choice = choiceFromKey(choices, value[0]);
            if (choice !== undefined && choice.value !== current) void choose(choice.value);
          }}
        >
          {choices.map((choice) => (
            <Toggle key={choiceKey(choice.value)} value={choiceKey(choice.value)}>
              {choice.label}
            </Toggle>
          ))}
        </ToggleGroup>
      </li>
    </ul>
  );
}
