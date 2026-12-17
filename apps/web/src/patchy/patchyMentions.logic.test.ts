import { describe, expect, it } from "vite-plus/test";

import { matchPatchyMentions, mentionRecords, mentionReference } from "./patchyMentions.logic.ts";
import { formatComposerContextReference } from "@patchy-desktop/shared/composerContextReferences";

const WREN = "00000000-0000-4000-8000-000000000001";
const DEALS = "00000000-0000-4000-8000-000000000002";
const OLD = "00000000-0000-4000-8000-000000000003";

const assistants = [
  { id: WREN, name: "Wren", isDefault: true, archivedAt: null, threadId: "thread-wren" },
  { id: DEALS, name: "Deal Watch", isDefault: false, archivedAt: null, threadId: "thread-deals" },
  {
    id: OLD,
    name: "Old Deals",
    isDefault: false,
    archivedAt: "2026-12-01T00:00:00Z",
    threadId: "t",
  },
];
const icon = { background: "#cdeebb", path: "M0 0H12V12Z" };
const patches = [
  { name: "new-business", title: "New Business", icon },
  { name: "deals-by-month", title: "Deals By Month" },
  { name: "kudos", title: "Kudos" },
];

const labels = (query: string, threadId: string | null = "thread-wren") =>
  matchPatchyMentions({ query, assistants, patches, threadId }).map((mention) =>
    mention.kind === "assistant" ? `@${mention.name}` : mention.title,
  );

describe("the @ list", () => {
  it("finds assistants and patches by any word, best match first, never the archived or this conversation's own", () => {
    expect(labels("")).toEqual(["@Deal Watch", "New Business", "Deals By Month", "Kudos"]);
    expect(labels("deal")).toEqual(["@Deal Watch", "Deals By Month"]);
    // A word inside the name ranks below a name that starts with it.
    expect(labels("bus")).toEqual(["New Business"]);
    expect(labels("month")).toEqual(["Deals By Month"]);
    // The name Patchy gives a patch finds it too; case doesn't matter.
    expect(labels("NEW-BUS")).toEqual(["New Business"]);
    expect(labels("wren", "thread-deals")).toEqual(["@Wren"]);
    expect(labels("zzz")).toEqual([]);
  });
});

describe("the @ list's cut", () => {
  it("ranks before it cuts, so weaker matches earlier in the catalogue never hide a better one", () => {
    const weak = Array.from({ length: 9 }, (_, index) => ({
      name: `archive-${index}`,
      title: `Archive ${index} (sales)`,
    }));
    const found = matchPatchyMentions({
      query: "sales",
      assistants: [],
      patches: [...weak, { name: "sales-board", title: "Sales Board" }],
      threadId: null,
    });
    expect(found[0]).toEqual({ kind: "patch", name: "sales-board", title: "Sales Board" });
    expect(found).toHaveLength(8);
  });
});

describe("a sent mention", () => {
  it("carries a record per chip: an assistant by id only, a patch by the name Patchy gives it", () => {
    const [deals] = matchPatchyMentions({
      query: "deal watch",
      assistants,
      patches,
      threadId: null,
    });
    const [business] = matchPatchyMentions({ query: "new", assistants, patches, threadId: null });
    expect(business).toMatchObject({ kind: "patch", icon });
    const chip = (reference: ReturnType<typeof mentionReference>) =>
      formatComposerContextReference(reference);
    const text = `Ask ${chip(mentionReference(deals!))} about ${chip(mentionReference(business!))} today`;
    expect(mentionRecords(text, [])).toEqual([
      {
        version: 1,
        kind: "patchy-assistant",
        contextId: `patchy-assistant_${DEALS}`,
        label: "Deal Watch",
        // Nothing of its reach, files or memory: the server words its name and job.
        payload: { assistantId: DEALS },
      },
      {
        version: 1,
        kind: "patchy-patch",
        contextId: "patchy-patch_new-business",
        label: "New Business",
        payload:
          'The person means their company\'s tool "New Business", which Patchy calls new-business. Use it by that name with your Patchy tools.',
      },
    ]);
    // A chip whose record the message already has, or any other kind, adds nothing.
    expect(mentionRecords(text, [{ contextId: `patchy-assistant_${DEALS}` }])).toHaveLength(1);
    expect(mentionRecords("plain words", [])).toEqual([]);
  });
});
