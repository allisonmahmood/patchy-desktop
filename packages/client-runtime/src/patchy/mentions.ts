// Patchy prototype: `@` in the composer, as plain functions: which assistants and patches match, the
// chip a pick puts in the message, and the record each chip carries when sent. An assistant's record
// names it only; the server words its name and job (AssistantMentions.ts), never its reach or
// memory. A patch's is the sentence the agent reads.
import type {
  ComposerContextId,
  ComposerContextRecord,
} from "@patchy-desktop/contracts/composerContext";
import {
  PATCHY_ASSISTANT_MENTION_KIND,
  PATCHY_PATCH_MENTION_KIND,
  type PatchyPatch,
} from "@patchy-desktop/contracts/patchy";
import {
  collectComposerContextReferences,
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@patchy-desktop/shared/composerContextReferences";

type MentionedPatch = Pick<PatchyPatch, "name" | "title" | "icon">;

export type PatchyMention =
  | {
      readonly kind: "assistant";
      readonly id: string;
      readonly name: string;
      readonly isDefault: boolean;
    }
  | ({ readonly kind: "patch" } & MentionedPatch);

/** At most this many of each in the `@` list. */
const MAX_ASSISTANTS = 12;
const MAX_PATCHES = 8;

/** 0: a field starts with the query; 1: a word in it does; 2: it holds it; null: no match. */
function rank(fields: ReadonlyArray<string>, query: string): number | null {
  if (query === "") return 0;
  let best: number | null = null;
  for (const field of fields) {
    const text = field.toLowerCase();
    const found = text.startsWith(query)
      ? 0
      : text.split(/[^\p{L}\p{N}]+/u).some((word) => word.startsWith(query))
        ? 1
        : text.includes(query)
          ? 2
          : null;
    if (found !== null && (best === null || found < best)) best = found;
  }
  return best;
}

/**
 * What `@` plus `query` finds: assistants (not archived, never the one whose conversation this
 * is) and patches (by their title or the name Patchy gives them), best match first, assistants
 * before patches when they match as well. Each list keeps its own order otherwise.
 */
export function matchPatchyMentions(input: {
  readonly query: string;
  readonly assistants: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly isDefault: boolean;
    readonly archivedAt: string | null;
    readonly threadId: string | null;
  }>;
  readonly patches: ReadonlyArray<MentionedPatch>;
  /** The conversation the composer writes to. */
  readonly threadId: string | null;
}): ReadonlyArray<PatchyMention> {
  const query = input.query.trim().toLowerCase();
  const assistants = input.assistants
    .filter((assistant) => assistant.archivedAt === null && assistant.threadId !== input.threadId)
    .flatMap((assistant) => {
      const found = rank([assistant.name], query);
      return found === null
        ? []
        : [
            {
              rank: found,
              mention: {
                kind: "assistant" as const,
                id: assistant.id,
                name: assistant.name,
                isDefault: assistant.isDefault,
              },
            },
          ];
    });
  const patches = input.patches.flatMap((patch) => {
    const found = rank([patch.title, patch.name], query);
    return found === null
      ? []
      : [
          {
            rank: found,
            mention: {
              kind: "patch" as const,
              name: patch.name,
              title: patch.title,
              ...(patch.icon ? { icon: patch.icon } : {}),
            },
          },
        ];
  });
  // Each list is ranked before it is cut, so weaker matches earlier in it never hide a better one.
  const best = <T extends { readonly rank: number }>(list: ReadonlyArray<T>, max: number) =>
    list
      .map((entry, order) => ({ ...entry, order }))
      .sort((a, b) => a.rank - b.rank || a.order - b.order)
      .slice(0, max);
  return [...best(assistants, MAX_ASSISTANTS), ...best(patches, MAX_PATCHES)]
    .map((entry, order) => ({ ...entry, order }))
    .sort((a, b) => a.rank - b.rank || a.order - b.order)
    .map((entry) => entry.mention);
}

/** The chip a picked mention puts in the message. */
export function mentionReference(mention: PatchyMention): {
  readonly kind: string;
  readonly contextId: ComposerContextId;
  readonly label: string;
} {
  const kind =
    mention.kind === "assistant" ? PATCHY_ASSISTANT_MENTION_KIND : PATCHY_PATCH_MENTION_KIND;
  const label = mention.kind === "assistant" ? mention.name : mention.title;
  return {
    kind,
    contextId: toKindScopedComposerContextId(
      kind,
      mention.kind === "assistant" ? mention.id : mention.name,
    ),
    label: sanitizeComposerContextLabel(label, kind),
  };
}

/** The sentence the agent reads for a patch the person mentioned. */
const patchMentionText = (title: string, name: string) =>
  `The person means their company's tool "${title}", which Patchy calls ${name}. Use it by that name with your Patchy tools.`;

/** The record a mention's chip carries, rebuilt from the chip alone; null for any other chip. */
export function mentionRecord(reference: {
  readonly kind: string;
  readonly contextId: ComposerContextId;
  readonly label: string;
}): ComposerContextRecord | null {
  const { kind, contextId, label } = reference;
  const prefix = `${kind}_`;
  if (!contextId.startsWith(prefix)) return null;
  const producerId = contextId.slice(prefix.length);
  const record = { version: 1, kind, contextId, label } as const;
  switch (kind) {
    case PATCHY_ASSISTANT_MENTION_KIND:
      return { ...record, payload: { assistantId: producerId } };
    case PATCHY_PATCH_MENTION_KIND:
      return { ...record, payload: patchMentionText(label, producerId) };
    default:
      return null;
  }
}

/**
 * The records the mentions in `text` carry when it is sent, one per chip, except any whose record
 * the message already has. Each is rebuilt from its chip, so a draft that outlived a reload still
 * sends whole.
 */
export function mentionRecords(
  text: string,
  existing: ReadonlyArray<{ readonly contextId: string }>,
): ReadonlyArray<ComposerContextRecord> {
  const have = new Set(existing.map((record) => record.contextId));
  return collectComposerContextReferences(text).flatMap((reference) => {
    if (have.has(reference.contextId)) return [];
    const record = mentionRecord(reference);
    if (record === null) return [];
    have.add(reference.contextId);
    return [record];
  });
}
