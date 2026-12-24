// `@` in the composer: outside Developer mode the person's assistants and their company's patches lead
// the base's list. Hook: features/thread/ComposerCommandMenu.tsx. A pick puts its chip in the message
// and its record in the draft (client-runtime/patchy/mentions), as the base's own mentions do.
import { useAtomValue } from "@effect/atom-react";
import {
  matchPatchyMentions,
  mentionRecord,
  mentionReference,
  type PatchyMention,
} from "@patchy-desktop/client-runtime/patchy/mentions";
import type { EnvironmentThreadShell } from "@patchy-desktop/client-runtime/state/models";
import type { EnvironmentProject } from "@patchy-desktop/client-runtime/state/shell";
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import type { ComposerContextRecord } from "@patchy-desktop/contracts/composerContext";
import type { ScopedThreadRef } from "@patchy-desktop/contracts/environment";
import type { Assistant } from "@patchy-desktop/contracts/patchy";
import { msg } from "gt-i18n";

import { useMessages } from "../i18n/messages.ts";
import { useDeveloperMode } from "./developerMode.ts";
import { AssistantMark, PatchMark } from "./marks.tsx";
import {
  assistantsAtom,
  assistantThreadsAtom,
  type Hosted,
  patchesAtom,
  patchyHostAtom,
} from "./state.ts";

/** One of ours in the composer's list. */
export interface PatchyMentionItem {
  readonly id: string;
  readonly type: "patchy-mention";
  readonly environmentId: EnvironmentId;
  readonly mention: PatchyMention;
  readonly record: ComposerContextRecord;
  readonly label: string;
  readonly description: string;
}

/** What `@` and `query` (null without an `@`) find of ours, and what the base may offer beside it. */
export function usePatchyMentions(input: {
  readonly threadRef: ScopedThreadRef;
  readonly query: string | null;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
}): {
  readonly items: ReadonlyArray<PatchyMentionItem>;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
} {
  const m = useMessages();
  const { environmentId, threadId } = input.threadRef;
  const developerMode = useDeveloperMode();
  const assistants = useAtomValue(assistantsAtom);
  const patches = useAtomValue(patchesAtom);
  const host = useAtomValue(patchyHostAtom);
  const hidden = useAtomValue(assistantThreadsAtom);
  if (developerMode || input.query === null) {
    return { items: [], threads: input.threads, projects: input.projects };
  }
  const items = matchPatchyMentions({
    query: input.query,
    assistants: assistants.filter((assistant) => assistant.environmentId === environmentId),
    // The agent reads patches as its own computer's Patchy account.
    patches: host?.environmentId === environmentId ? patches : [],
    threadId,
  }).flatMap((mention): ReadonlyArray<PatchyMentionItem> => {
    const record = mentionRecord(mentionReference(mention));
    if (record === null) return [];
    const assistant = mention.kind === "assistant";
    return [
      {
        id: record.contextId,
        type: "patchy-mention",
        environmentId,
        mention,
        record,
        label: assistant ? mention.name : mention.title,
        description: assistant ? m(msg("Assistant")) : m(msg("Patch")),
      },
    ];
  });
  return {
    items,
    // An assistant is mentioned as itself, not by its conversation or its runs.
    threads: input.threads.filter((shell) => !hidden.has(`${shell.environmentId}:${shell.id}`)),
    // Projects are Developer mode's: here they'd be each assistant's folder, beside itself.
    projects: [],
  };
}

export function PatchyMentionMark(props: { readonly item: PatchyMentionItem }) {
  const { mention, environmentId } = props.item;
  return mention.kind === "assistant" ? (
    <AssistantMark
      assistant={{ ...mention, environmentId, id: mention.id as Hosted<Assistant>["id"] }}
      size={24}
    />
  ) : (
    <PatchMark patch={mention} size={24} />
  );
}
