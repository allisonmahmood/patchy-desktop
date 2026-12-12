// Patchy prototype: what a conversation is told when the person mentions an assistant with `@` in
// the composer. Pure. Only its name and its job: the conversation gets none of its reach, memory,
// skills or folder, and its thread's tools are never touched. The intake swaps the mention's record
// for this text (AssistantRegistry.ts `withMentions`).
import { asParagraph } from "./AssistantProposal.ts";

const JOB_MAX = 400;

/** One line of a name, so it can't break out of the sentence it sits in. */
const oneLine = (text: string, max: number) => {
  const line = asParagraph(text);
  return Array.from(line).length <= max
    ? line
    : `${Array.from(line)
        .slice(0, max - 1)
        .join("")}…`;
};

/**
 * The job from an assistant's IDENTITY.md: the text under its "## Job" heading (as a proposal writes
 * it), else its first paragraph that isn't a heading; null when it has none.
 */
export function jobOf(identity: string): string | null {
  const lines = identity.split(/\r?\n/);
  const heading = lines.findIndex((line) => /^##\s+job\s*$/i.test(line.trim()));
  const paragraphs = (heading === -1 ? lines : lines.slice(heading + 1))
    .join("\n")
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph !== "");
  const first =
    heading === -1
      ? paragraphs.find((paragraph) => !paragraph.startsWith("#"))
      : paragraphs[0]?.startsWith("#")
        ? undefined
        : paragraphs[0];
  if (first === undefined) return null;
  const job = oneLine(first, JOB_MAX);
  return job === "" ? null : job;
}

/** What the conversation reads for a mention of the assistant `name` (null: it no longer exists). */
export function mentionText(
  assistant: {
    readonly name: string;
    readonly isDefault: boolean;
    readonly job: string | null;
  } | null,
): string {
  if (assistant === null) {
    return "The person mentioned one of their assistants, which no longer exists.";
  }
  return [
    `The person mentioned their assistant "${oneLine(assistant.name, 60)}"${assistant.isDefault ? ", their first assistant" : ""}.`,
    assistant.job === null ? "Its job isn't written down." : `Its job: ${assistant.job}`,
    "This is so you know whom they mean. You can't act as it, use what it reaches or read its memory; to have it do something, the person asks it in its own conversation.",
  ].join("\n");
}
