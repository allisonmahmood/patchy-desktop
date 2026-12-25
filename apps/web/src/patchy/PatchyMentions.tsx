// Patchy prototype: `@` finds assistants and patches first in the composer's list, outside developer
// mode (client-runtime/patchy/mentions). Hooks: useComposerMenuItems.ts (items), ComposerCommandMenu.tsx
// (item type, mark), ChatComposer.tsx (the pick), composerContextPresentation.tsx and
// UserMessageContextChips.tsx (chips); the records ride on send (PatchyRunCards.tsx).
import { useParams } from "@tanstack/react-router";
import { useEnvironmentIdentities } from "~/state/environments";
import { useGT } from "gt-react";
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import {
  PATCHY_ASSISTANT_MENTION_KIND,
  PATCHY_PATCH_MENTION_KIND,
} from "@patchy-desktop/contracts/patchy";

import type { ComposerTrigger } from "~/composer-logic";
import { extendReplacementRangeForTrailingSpace } from "~/composer-logic";
import { ContextChipShell } from "~/components/contextChipParts";
import { formatInlineContextReference } from "@patchy-desktop/client-runtime/composer-editor/inline-context-references";

import {
  matchPatchyMentions,
  mentionReference,
  type PatchyMention,
} from "@patchy-desktop/client-runtime/patchy/mentions";

import { useAssistants } from "./patchyAssistants";
import { AssistantMark, PatchMark } from "./PatchyMark";
import { useDeveloperMode, usePatchyPatches } from "./patchyState";

/** An assistant or a patch in the composer's `@` list (a member of `ComposerCommandItem`). */
export interface PatchyMentionItem {
  readonly id: string;
  readonly type: "patchy-mention";
  readonly environmentId: EnvironmentId;
  readonly mention: PatchyMention;
  /** The chip a pick puts in the message. */
  readonly reference: ReturnType<typeof mentionReference>;
  readonly label: string;
  readonly description: string;
}

const NONE: ReadonlyArray<PatchyMentionItem> = [];

const isMentionItem = (item: { readonly type: string }): item is PatchyMentionItem =>
  item.type === "patchy-mention";

/** What `@` plus what follows finds of ours; none for another trigger or in developer mode. */
export function usePatchyMentionItems(
  environmentId: EnvironmentId,
  trigger: ComposerTrigger | null,
  threadId: string | null,
): ReadonlyArray<PatchyMentionItem> {
  const gt = useGT();
  const developerMode = useDeveloperMode();
  const target = trigger?.kind === "path" && !developerMode ? environmentId : null;
  const { assistants } = useAssistants(target);
  const patches = usePatchyPatches(target).data?.patches;
  if (trigger?.kind !== "path" || developerMode) return NONE;
  return matchPatchyMentions({
    query: trigger.query,
    assistants: assistants ?? [],
    patches: patches ?? [],
    threadId,
  }).map((mention) => ({
    id:
      mention.kind === "assistant"
        ? `patchy-assistant:${mention.id}`
        : `patchy-patch:${mention.name}`,
    type: "patchy-mention",
    environmentId,
    mention,
    reference: mentionReference(mention),
    label: mention.kind === "assistant" ? mention.name : mention.title,
    description: mention.kind === "assistant" ? gt`Assistant` : gt`Patch`,
  }));
}

/**
 * The text a pick puts in place of the `@` it was picked from (the chip and a space), as the
 * composer's replacement takes it; null outside an `@`. Hook: ChatComposer.tsx's pick.
 */
export function patchyMentionChipText(
  item: PatchyMentionItem,
  trigger: ComposerTrigger,
  prompt: string,
): readonly [number, number, string, { readonly expectedText: string }] | null {
  if (trigger.kind !== "path") return null;
  const text = `${formatInlineContextReference(item.reference)} `;
  const end = extendReplacementRangeForTrailingSpace(prompt, trigger.rangeEnd, text);
  return [trigger.rangeStart, end, text, { expectedText: prompt.slice(trigger.rangeStart, end) }];
}

/** An item's mark in the list, for ours: an assistant's sticker, or a patch's icon. */
export function PatchyMentionMark(props: { readonly item: { readonly type: string } }) {
  if (!isMentionItem(props.item)) return null;
  const { mention } = props.item;
  return mention.kind === "assistant" ? (
    <AssistantMark
      environmentId={props.item.environmentId}
      name={mention.name}
      id={mention.id}
      isDefault={mention.isDefault}
      size={16}
    />
  ) : (
    <PatchMark patch={mention} size={16} />
  );
}

/**
 * The chip of a mention, in the composer and in a sent message, by its label; null for any other
 * kind. Hooks: composerContextPresentation.tsx's and UserMessageContextChips.tsx's fallbacks.
 */
export function patchyMentionChip(kind: string, label: string) {
  return kind === PATCHY_ASSISTANT_MENTION_KIND || kind === PATCHY_PATCH_MENTION_KIND ? (
    <MentionChip kind={kind} label={label} />
  ) : null;
}

/** A mention's chip, with the same mark as the sidebar. */
function MentionChip(props: { readonly kind: string; readonly label: string }) {
  const gt = useGT();
  const environmentId = useParams({ strict: false, select: (params) => params.environmentId });
  const host =
    useEnvironmentIdentities().find((entry) => entry.environmentId === environmentId)
      ?.environmentId ?? null;
  const { assistants } = useAssistants(host);
  const patches = usePatchyPatches(host).data?.patches;
  const { kind, label } = props;
  if (kind === PATCHY_ASSISTANT_MENTION_KIND) {
    const assistant = assistants?.find((entry) => entry.name === label);
    return (
      <ContextChipShell
        icon={
          <AssistantMark
            environmentId={assistant ? host : null}
            name={label}
            id={assistant?.id ?? label}
            isDefault={assistant?.isDefault ?? false}
            size={14}
          />
        }
        label={label}
        aria-label={gt`Assistant ${{ label }}`}
      />
    );
  }
  const patch = patches?.find((entry) => entry.title === label);
  return (
    <ContextChipShell
      icon={<PatchMark patch={patch ?? { name: label }} size={14} />}
      label={label}
      aria-label={gt`Patch ${{ label }}`}
    />
  );
}
