// Patchy prototype: what an assistant's sessions are told. The standing context (who it is, what it
// remembers, where its files are) rides the standing-instructions seam (provider-core's
// `Patchy.instructions`), which every adapter rebuilds per turn or per process and which survives a
// provider's compaction; the short per-turn header rides the prompt (ProviderTurnStartService).
// Both are read from disk when they are built, since agents edit the files with their own tools.
// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- adapters build instructions synchronously, per turn
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { parse as parseYaml } from "yaml";

import { readPatchyConnection } from "./PatchyConnection.ts";

export const IDENTITY_FILE = "IDENTITY.md";
export const MEMORY_FILE = "MEMORY.md";
export const SKILLS_DIR = "skills";
export const SKILL_FILE = "SKILL.md";

/** What of MEMORY.md is shown, at most; agents edit the file directly, so the cap holds here. */
export const MEMORY_CAP_BYTES = 4096;
/** IDENTITY.md is written by the person; past this only its beginning is shown. */
export const IDENTITY_CAP_BYTES = 4096;
const SKILLS_SHOWN = 20;
const SKILL_DESCRIPTION_MAX = 200;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** MEMORY.md as injected: whole up to the cap; past it, the newest part within the cap. */
export function memoryForInjection(memory: string): {
  readonly text: string;
  readonly bytes: number;
  readonly cut: boolean;
} {
  const bytes = encoder.encode(memory);
  if (bytes.length <= MEMORY_CAP_BYTES) return { text: memory, bytes: bytes.length, cut: false };
  let start = bytes.length - MEMORY_CAP_BYTES;
  // Start at a line when the tail holds a line break, else at a character.
  const lineBreak = bytes.indexOf(0x0a, start - 1);
  if (lineBreak !== -1 && lineBreak + 1 < bytes.length) start = lineBreak + 1;
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start += 1;
  return { text: decoder.decode(bytes.subarray(start)), bytes: bytes.length, cut: true };
}

/** IDENTITY.md as injected: whole up to the cap, else its beginning, ending at a whole line. */
export function identityForInjection(identity: string): {
  readonly text: string;
  readonly cut: boolean;
} {
  const bytes = encoder.encode(identity);
  if (bytes.length <= IDENTITY_CAP_BYTES) return { text: identity, cut: false };
  let end = IDENTITY_CAP_BYTES;
  const lineBreak = bytes.lastIndexOf(0x0a, end);
  if (lineBreak > 0) end = lineBreak;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return { text: decoder.decode(bytes.subarray(0, end)), cut: true };
}

export interface AssistantSkillSummary {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
}

export interface AssistantFiles {
  readonly name: string;
  readonly folder: string;
  readonly identity: string;
  readonly memory: string;
  readonly skills: ReadonlyArray<AssistantSkillSummary>;
}

const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`;

/** The standing context for an assistant's sessions. */
export function renderAssistantInstructions(files: AssistantFiles): string {
  const identity = identityForInjection(files.identity.trim());
  const memory = memoryForInjection(files.memory.trim());
  const skills = files.skills.slice(0, SKILLS_SHOWN);
  return [
    "<assistant>",
    `You are ${files.name}, the person's assistant. This conversation is yours: they come back to it over days, and it continues.`,
    `Your own folder is ${files.folder}. These files in it are yours to read and edit:`,
    `- ${IDENTITY_FILE}: who you are and how you work. Follow it.`,
    `- ${MEMORY_FILE}: what you remember. When you learn something worth keeping (a fact about the person or their work, a preference, a decision), edit ${MEMORY_FILE} yourself right away. Keep it short and current: rewrite or remove what is no longer true, and keep it under ${kb(MEMORY_CAP_BYTES)}, which is all you are shown of it.`,
    `- ${SKILLS_DIR}/<name>/${SKILL_FILE}: how you do a particular job. Read it before you do that job.`,
    "",
    "<identity>",
    identity.text === "" ? "(empty)" : identity.text,
    "</identity>",
    ...(identity.cut
      ? [
          `${IDENTITY_FILE} is longer than ${kb(IDENTITY_CAP_BYTES)}, so only its beginning is shown. Suggest shortening it to the person.`,
        ]
      : []),
    "",
    "<memory>",
    memory.text === "" ? "(empty)" : memory.text,
    "</memory>",
    ...(memory.cut
      ? [
          `${MEMORY_FILE} is ${kb(memory.bytes)}, more than the ${kb(MEMORY_CAP_BYTES)} shown, so only its newest part is above. Consolidate it now: merge entries, drop what is stale, keep what still matters, and bring it under ${kb(MEMORY_CAP_BYTES)}.`,
        ]
      : []),
    ...(skills.length === 0
      ? []
      : [
          "",
          "Skills you have (read the file before you use one):",
          ...skills.map(
            (skill) =>
              `- ${skill.name}: ${skill.description || "no description"} (${SKILLS_DIR}/${skill.slug}/${SKILL_FILE})`,
          ),
          ...(files.skills.length > SKILLS_SHOWN
            ? [`- and ${files.skills.length - SKILLS_SHOWN} more in ${SKILLS_DIR}/`]
            : []),
        ]),
    "</assistant>",
  ].join("\n");
}

/**
 * What started a turn. Only the person typing, for now; schedules and the patch that is open
 * join this as their slices land.
 */
export type TurnTrigger = { readonly kind: "person"; readonly name: string | null };

/** A turn's header, well under 100 tokens: the local date and time, and what started the turn. */
export function renderTurnHeader(input: {
  readonly now: Date;
  readonly timeZone: string;
  readonly trigger: TurnTrigger | undefined;
}): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: input.timeZone,
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(input.now)
      .map((part) => [part.type, part.value]),
  );
  const now = `${parts.weekday} ${parts.day} ${parts.month} ${parts.year}, ${parts.hour}:${parts.minute} (${input.timeZone})`;
  const from =
    input.trigger === undefined
      ? ""
      : ` From: ${input.trigger.name ?? "the person"}, in this chat.`;
  return `[Now: ${now}.${from}]`;
}

/** A SKILL.md's name and description, from its frontmatter; the folder's name otherwise. */
export function readSkillSummary(slug: string, contents: string): AssistantSkillSummary {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(contents);
  let record: unknown;
  try {
    record = match === null ? undefined : parseYaml(match[1] ?? "");
  } catch {
    record = undefined;
  }
  const field = (key: string) => {
    const value =
      typeof record === "object" && record !== null && key in record
        ? (record as Record<string, unknown>)[key]
        : undefined;
    return typeof value === "string" ? value.replaceAll(/\s+/g, " ").trim() : "";
  };
  const description = field("description");
  return {
    slug,
    name: field("name") || slug,
    description:
      description.length > SKILL_DESCRIPTION_MAX
        ? `${description.slice(0, SKILL_DESCRIPTION_MAX - 1)}…`
        : description,
  };
}

// Which folders are assistants', kept by the assistants service: their root and each id's name.
let registry: { readonly root: string; readonly names: ReadonlyMap<string, string> } | undefined;

export function setAssistantRegistry(root: string, names: ReadonlyMap<string, string>): void {
  registry = { root: NodePath.resolve(root), names };
}

/** The assistant whose folder `cwd` is, if any. */
export function assistantForFolder(
  cwd: string | null | undefined,
): { readonly id: string; readonly name: string; readonly folder: string } | undefined {
  if (registry === undefined || cwd === null || cwd === undefined) return undefined;
  const folder = NodePath.resolve(cwd);
  if (NodePath.dirname(folder) !== registry.root) return undefined;
  const id = NodePath.basename(folder);
  const name = registry.names.get(id);
  return name === undefined ? undefined : { id, name, folder };
}

const readText = (file: string) => {
  try {
    return NodeFS.readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

/** The skills in an assistant's folder, by folder name. */
export function readAssistantSkills(folder: string): ReadonlyArray<AssistantSkillSummary> {
  let slugs: Array<string>;
  try {
    slugs = NodeFS.readdirSync(NodePath.join(folder, SKILLS_DIR), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => entry.name)
      .toSorted();
  } catch {
    return [];
  }
  return slugs.flatMap((slug) => {
    const file = NodePath.join(folder, SKILLS_DIR, slug, SKILL_FILE);
    return NodeFS.existsSync(file) ? [readSkillSummary(slug, readText(file))] : [];
  });
}

/** The standing context for a session working in `cwd`; "" unless it is an assistant's folder. */
export function assistantInstructionsForFolder(cwd: string): string {
  const assistant = assistantForFolder(cwd);
  if (assistant === undefined) return "";
  return renderAssistantInstructions({
    name: assistant.name,
    folder: assistant.folder,
    identity: readText(NodePath.join(assistant.folder, IDENTITY_FILE)),
    memory: readText(NodePath.join(assistant.folder, MEMORY_FILE)),
    skills: readAssistantSkills(assistant.folder),
  });
}

/**
 * A prompt in an assistant's conversation, with its header first. Only what a person or agent
 * wrote gets one: slash commands and empty resumes go as they are. Hook: ProviderTurnStartService.
 */
export function withTurnHeader(
  cwd: string | null,
  message: { readonly createdBy: string },
  text: string,
): string {
  if (text.trim() === "" || text.trimStart().startsWith("/")) return text;
  if (assistantForFolder(cwd) === undefined) return text;
  const header = renderTurnHeader({
    now: new Date(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    trigger:
      message.createdBy === "user"
        ? { kind: "person", name: readPatchyConnection()?.person.name ?? null }
        : undefined,
  });
  return `${header}\n\n${text}`;
}
