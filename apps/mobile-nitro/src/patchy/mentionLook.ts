// How a mention's chip looks in the composer. Hook: features/thread/composerChips.ts, which otherwise
// draws a kind it doesn't know as unavailable.
import {
  PATCHY_ASSISTANT_MENTION_KIND,
  PATCHY_PATCH_MENTION_KIND,
} from "@patchy-desktop/contracts/patchy";

const LOOKS: Readonly<Record<string, { accent: string; symbol: string; icon: null }>> = {
  [PATCHY_ASSISTANT_MENTION_KIND]: { accent: "", symbol: "person.crop.circle", icon: null },
  [PATCHY_PATCH_MENTION_KIND]: { accent: "", symbol: "square.grid.2x2", icon: null },
};

export const patchyMentionLook = (kind: string) =>
  Object.hasOwn(LOOKS, kind) ? LOOKS[kind]! : null;
