// Patchy prototype: what an assistant's conversation is told, rendered from its files. The standing
// context (who it is, what it remembers, where its files are) rides the standing-instructions seam;
// the short header rides each prompt. Files are read with bounded, asynchronous reads that never
// leave the assistant's own folder; AssistantRegistry.ts holds the result for the synchronous seams.
// oxlint-disable effecttsgo/global-date -- a turn's header names the wall-clock time
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { parse as parseYaml } from "yaml";

/** `<home>/assistants/<id>/`: every assistant's folder is in it. */
export const ASSISTANTS_DIR = "assistants";
export const IDENTITY_FILE = "IDENTITY.md";
export const MEMORY_FILE = "MEMORY.md";
export const SKILLS_DIR = "skills";
export const SKILL_FILE = "SKILL.md";

/** What of MEMORY.md is shown, at most; agents edit the file directly, so the cap holds here. */
export const MEMORY_CAP_BYTES = 4096;
/** Read past the cap, so the shown part can start on a whole line. */
const MEMORY_READ_MARGIN_BYTES = 1024;
/** IDENTITY.md is written by the person; past this only its beginning is shown. */
export const IDENTITY_CAP_BYTES = 8192;
export const SKILLS_SHOWN = 20;
const SKILL_HEAD_BYTES = 2048;
const SKILL_NAME_MAX = 80;
const SKILL_DESCRIPTION_MAX = 200;
const PERSON_NAME_MAX = 80;
const decoder = new TextDecoder();

export class UnsafeAssistantPath extends Schema.TaggedError<UnsafeAssistantPath>()(
  "UnsafeAssistantPath",
  { path: Schema.String },
) {
  override get message(): string {
    return `${this.path} is not a plain file or folder inside the assistant's own folder, so Patchy won't use it.`;
  }
}

/** Code points, never a split surrogate pair; an ellipsis when cut. */
const cutText = (text: string, max: number) => {
  const points = Array.from(text);
  return points.length <= max ? text : `${points.slice(0, max - 1).join("")}…`;
};

/** Starts at the first whole character, and at the first whole line when one starts in the window. */
const fromBoundary = (bytes: Uint8Array, preferLine: boolean) => {
  let start = 0;
  if (preferLine) {
    const lineBreak = bytes.indexOf(0x0a);
    if (lineBreak !== -1 && lineBreak + 1 < bytes.length) start = lineBreak + 1;
  }
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start += 1;
  return bytes.subarray(start);
};

/** The bytes without a last character the window cut short. */
const wholeCharacters = (bytes: Uint8Array) => {
  let lead = bytes.length - 1;
  while (lead > 0 && bytes.length - lead < 4 && (bytes[lead]! & 0xc0) === 0x80) lead -= 1;
  const first = bytes[lead] ?? 0;
  const length = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1;
  return lead + length > bytes.length ? bytes.subarray(0, lead) : bytes;
};

/** Ends at the last whole line when one ends in the window, else at the last whole character. */
const toBoundary = (bytes: Uint8Array) => {
  const lineBreak = bytes.lastIndexOf(0x0a);
  return lineBreak > 0 ? bytes.subarray(0, lineBreak) : wholeCharacters(bytes);
};

/** A file as it is shown: its text, whether it was cut, and its whole size. */
export type FileShown =
  | { readonly kind: "read"; readonly text: string; readonly cut: boolean; readonly bytes: number }
  | { readonly kind: "missing" | "unreadable" };

/** MEMORY.md as injected, from its last bytes: whole up to the cap; past it, the newest part. */
function memoryShown(tail: Uint8Array, size: number): FileShown {
  if (size <= MEMORY_CAP_BYTES)
    return { kind: "read", text: decoder.decode(tail), cut: false, bytes: size };
  const window = tail.subarray(Math.max(0, tail.length - MEMORY_CAP_BYTES));
  // A line that starts before the window is dropped, unless the window holds no line break at all.
  return { kind: "read", text: decoder.decode(fromBoundary(window, true)), cut: true, bytes: size };
}

/** IDENTITY.md as injected, from its first bytes: whole up to the cap, else its beginning. */
function identityShown(head: Uint8Array, size: number): FileShown {
  if (size <= IDENTITY_CAP_BYTES)
    return { kind: "read", text: decoder.decode(head), cut: false, bytes: size };
  return {
    kind: "read",
    text: decoder.decode(toBoundary(head.subarray(0, IDENTITY_CAP_BYTES))),
    cut: true,
    bytes: size,
  };
}

// A file's text can't close the block it sits in: its closing markers are broken up.
const CLOSING = /<\/(identity|memory|assistant)\b/gi;
const neutralised = (text: string) => text.replaceAll(CLOSING, "<⁠/$1");

export interface AssistantSkillSummary {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
}

export interface AssistantFiles {
  readonly name: string;
  readonly folder: string;
  readonly identity: FileShown;
  readonly memory: FileShown;
  readonly skills: ReadonlyArray<AssistantSkillSummary>;
  /** More skills than were listed. */
  readonly moreSkills: boolean;
  /** What it learns goes to the company's knowledge in Patchy, which it may save to. */
  readonly savesKnowledge: boolean;
}

const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`;

const block = (tag: string, file: string, shown: FileShown, note: (bytes: number) => string) =>
  shown.kind !== "read"
    ? [
        `<${tag}>`,
        shown.kind === "missing" ? `${file} is missing.` : `${file} couldn't be read.`,
        `</${tag}>`,
      ]
    : [
        `<${tag}>`,
        shown.text.trim() === "" ? "(empty)" : neutralised(shown.text.trim()),
        `</${tag}>`,
        ...(shown.cut ? [note(shown.bytes)] : []),
      ];

/**
 * What MEMORY.md is for. Where the assistant can save to the company's knowledge, that is the one
 * home for facts and preferences: one kept in both places goes stale in one of them.
 */
const memoryPurpose = (savesKnowledge: boolean) =>
  `${
    savesKnowledge
      ? "your own working notes, such as what you are in the middle of and what a scheduled run needs next time. Facts, decisions, rules and preferences don't go here: save them with save_company_knowledge, private ones as personal, so the person's other assistants and the colleagues who need them have them too."
      : `what you remember. When you learn something worth keeping (a fact about the person or their work, a preference, a decision), edit ${MEMORY_FILE} yourself right away.`
  } Keep it short and current: rewrite or remove what is no longer true, and keep it under ${kb(MEMORY_CAP_BYTES)}, which is all you are shown of it.`;

/** Marks a memory key as told with the company's knowledge as the home for facts. */
const COMPANY_KEY = "+company";
/** A read's keys as a session that does or doesn't save to the company's knowledge is told them. */
export const toldKeys = (
  { identity, memory }: AssistantContextRead["keys"],
  savesKnowledge: boolean,
): AssistantContextRead["keys"] => ({
  identity,
  memory: savesKnowledge ? `${memory}${COMPANY_KEY}` : memory,
});
/** Whether what MEMORY.md is for differs between two of its keys, whatever the file says. */
export const memoryPurposeMoved = (told: string, now: string) =>
  told.endsWith(COMPANY_KEY) !== now.endsWith(COMPANY_KEY);
/** Whether the file itself differs between two of its keys. */
export const memoryFileMoved = (told: string, now: string) =>
  told.replace(COMPANY_KEY, "") !== now.replace(COMPANY_KEY, "");

/** The standing context for an assistant's conversation. */
export function renderAssistantInstructions(files: AssistantFiles): string {
  return [
    "<assistant>",
    `You are ${neutralised(files.name)}, the person's assistant. This conversation is yours: they come back to it over days, and it continues. Other instructions you have may give you another name; here your name is ${neutralised(files.name)}.`,
    `Your own folder is ${files.folder}. These files in it are yours to read and edit:`,
    `- ${IDENTITY_FILE}: who you are and how you work. Follow it.`,
    `- ${MEMORY_FILE}: ${memoryPurpose(files.savesKnowledge)}`,
    `- ${SKILLS_DIR}/<name>/${SKILL_FILE}: how you do a particular job. Read it before you do that job.`,
    "",
    ...block(
      "identity",
      IDENTITY_FILE,
      files.identity,
      () =>
        `${IDENTITY_FILE} is longer than ${kb(IDENTITY_CAP_BYTES)}, so only its beginning is shown. Suggest shortening it to the person.`,
    ),
    "",
    ...block(
      "memory",
      MEMORY_FILE,
      files.memory,
      (bytes) =>
        `${MEMORY_FILE} is ${kb(bytes)}, more than the ${kb(MEMORY_CAP_BYTES)} shown, so only its newest part is above. Consolidate it now: merge entries, drop what is stale, keep what still matters, and bring it under ${kb(MEMORY_CAP_BYTES)}.`,
    ),
    ...(files.skills.length === 0
      ? []
      : [
          "",
          "Skills you have (read the file before you use one):",
          ...files.skills.map(
            (skill) =>
              `- ${neutralised(skill.name)}: ${neutralised(skill.description) || "no description"} (${SKILLS_DIR}/${skill.slug}/${SKILL_FILE})`,
          ),
          ...(files.moreSkills ? [`- and more in ${SKILLS_DIR}/`] : []),
        ]),
    "</assistant>",
  ].join("\n");
}

/** A SKILL.md's name and description, from the frontmatter at its head; the folder's name otherwise. */
function readSkillSummary(slug: string, head: string): AssistantSkillSummary {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head);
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
  return {
    slug,
    name: cutText(field("name") || slug, SKILL_NAME_MAX),
    description: cutText(field("description"), SKILL_DESCRIPTION_MAX),
  };
}

/**
 * The assistant's folder, by its real path. Refused when it is a symlink, or resolves anywhere but
 * directly inside the assistants folder.
 */
export const assistantFolder = Effect.fn("AssistantContext.assistantFolder")(function* (
  root: string,
  id: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = path.join(root, id);
  const unsafe = () => new UnsafeAssistantPath({ path: folder });
  const realRoot = yield* fs.realPath(root).pipe(Effect.mapError(unsafe));
  const real = yield* fs.realPath(folder).pipe(Effect.mapError(unsafe));
  if (real !== path.join(realRoot, id)) return yield* unsafe();
  return real;
});

/**
 * One of an assistant's files, by path. Refused when the folder is unsafe or the file is a symlink
 * (dangling ones included, which a write would otherwise follow). A missing file is fine.
 */
export const assistantFile = Effect.fn("AssistantContext.assistantFile")(function* (
  root: string,
  id: string,
  file: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = path.join(yield* assistantFolder(root, id), file);
  const isLink = yield* fs.readLink(target).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  if (isLink) return yield* new UnsafeAssistantPath({ path: target });
  return target;
});

/**
 * A plain file's size: refused, before anything opens it, when it is a symlink, a FIFO or anything
 * else that isn't a regular file. A file swapped between this check and the open isn't guarded
 * against: the agent already has the person's own file access.
 */
export const regularFileSize = Effect.fn("AssistantContext.regularFileSize")(function* (
  file: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const isLink = yield* fs.readLink(file).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  if (isLink) return yield* new UnsafeAssistantPath({ path: file });
  const info = yield* fs.stat(file);
  if (info.type !== "File") return yield* new UnsafeAssistantPath({ path: file });
  return Number(info.size);
});

/** At most `max` bytes of a regular file, from its start or its end, and its whole size. */
const readBounded = (file: string, max: number, from: "head" | "tail") =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const size = yield* regularFileSize(file);
      const handle = yield* fs.open(file, { flag: "r" });
      const length = Math.min(size, max);
      const bytes = yield* handle.readAlloc(length, {
        position: BigInt(from === "head" ? 0 : size - length),
      });
      return { bytes: Option.getOrElse(bytes, () => new Uint8Array()), size };
    }),
  );

// Past this a file's key is its size and time rather than its hash; the files an agent keeps are
// far smaller.
const KEY_HASH_MAX_BYTES = 1024 * 1024;

/** What is shown of a file and its key; a file that is missing, or can't be read, says so. */
const shown = Effect.fn("AssistantContext.shown")(function* <E>(
  read: Effect.Effect<
    { readonly bytes: Uint8Array; readonly size: number },
    E,
    FileSystem.FileSystem
  >,
  file: string,
  render: (bytes: Uint8Array, size: number) => FileShown,
) {
  const fs = yield* FileSystem.FileSystem;
  const digest = yield* Digest.Digest;
  const isLink = yield* fs.readLink(file).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  if (!isLink && !(yield* fs.exists(file).pipe(Effect.orElseSucceed(() => true)))) {
    return { shown: { kind: "missing" } satisfies FileShown, key: "missing" };
  }
  const unreadable = { shown: { kind: "unreadable" } satisfies FileShown, key: "unreadable" };
  return yield* Effect.gen(function* () {
    const { bytes, size } = yield* read;
    // The key covers the whole file, so an edit outside the shown part still counts as a change.
    const key =
      size > KEY_HASH_MAX_BYTES
        ? `${size}:${Option.getOrElse(
            Option.map((yield* fs.stat(file)).mtime, (time) => time.getTime()),
            () => 0,
          )}`
        : Hex.encode(
            yield* digest.digest(Digest.sha256, yield* fs.readFile(file)).pipe(Effect.orDie),
          );
    return { shown: render(bytes, size), key };
  }).pipe(Effect.orElseSucceed(() => unreadable));
});

/** The skills in an assistant's folder, by folder name: at most SKILLS_SHOWN, each from its head. */
export const readAssistantSkills = Effect.fn("AssistantContext.readAssistantSkills")(function* (
  folder: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const skillsDir = path.join(folder, SKILLS_DIR);
  // Only a real folder is listed: a symlink in its place would list somewhere else.
  const isLink = yield* fs.readLink(skillsDir).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  const isDirectory = yield* fs.stat(skillsDir).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.orElseSucceed(() => false),
  );
  const entries =
    isLink || !isDirectory
      ? []
      : yield* fs.readDirectoryEntries(skillsDir).pipe(Effect.orElseSucceed(() => []));
  // Symlinked skill folders are skipped: they would read outside the assistant's folder.
  const slugs = entries
    .filter((entry) => entry.type === "Directory" && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .toSorted();
  const skills = yield* Effect.forEach(slugs.slice(0, SKILLS_SHOWN), (slug) =>
    readBounded(path.join(folder, SKILLS_DIR, slug, SKILL_FILE), SKILL_HEAD_BYTES, "head").pipe(
      Effect.map(({ bytes }) => [readSkillSummary(slug, decoder.decode(bytes))]),
      Effect.orElseSucceed(() => []),
    ),
  );
  return { skills: skills.flat(), more: slugs.length > SKILLS_SHOWN };
});

export interface AssistantContextRead {
  readonly text: string;
  /** The same for a session that saves to the company's knowledge. */
  readonly savingText: string;
  /** One key per file, changing whenever the file does. */
  readonly keys: { readonly identity: string; readonly memory: string };
}

/** Reads an assistant's files, bounded, and renders its standing context. */
export const readAssistantContext = Effect.fn("AssistantContext.readAssistantContext")(function* (
  root: string,
  assistant: { readonly id: string; readonly name: string },
) {
  const path = yield* Path.Path;
  const folder = yield* assistantFolder(root, assistant.id);
  const fileShown = (
    file: string,
    read: (
      file: string,
    ) => Effect.Effect<
      { readonly shown: FileShown; readonly key: string },
      never,
      FileSystem.FileSystem | Digest.Digest
    >,
  ) =>
    assistantFile(root, assistant.id, file).pipe(
      Effect.flatMap(read),
      Effect.orElseSucceed(() => ({
        shown: { kind: "unreadable" } as FileShown,
        key: "unreadable",
      })),
    );
  const identity = yield* fileShown(IDENTITY_FILE, (file) =>
    shown(readBounded(file, IDENTITY_CAP_BYTES, "head"), file, identityShown),
  );
  const memory = yield* fileShown(MEMORY_FILE, (file) =>
    shown(
      readBounded(file, MEMORY_CAP_BYTES + MEMORY_READ_MARGIN_BYTES, "tail"),
      file,
      memoryShown,
    ),
  );
  const { skills, more } = yield* readAssistantSkills(folder);
  const files = {
    name: assistant.name,
    folder: path.join(root, assistant.id),
    identity: identity.shown,
    memory: memory.shown,
    skills,
    moreSkills: more,
  };
  return {
    text: renderAssistantInstructions({ ...files, savesKnowledge: false }),
    savingText: renderAssistantInstructions({ ...files, savesKnowledge: true }),
    keys: { identity: identity.key, memory: memory.key },
  } satisfies AssistantContextRead;
});

/** What started a turn: the person typing, or a schedule. The open patch joins with its ticket. */
export type TurnTrigger =
  | { readonly kind: "person"; readonly name: string | null }
  | { readonly kind: "schedule" };

// A name can't add lines or brackets to the header.
const personName = (name: string) =>
  cutText(
    name
      .replaceAll(/[\p{Cc}\p{Zl}\p{Zp}[\]<>]/gu, " ")
      .replaceAll(/\s+/g, " ")
      .trim(),
    PERSON_NAME_MAX,
  );

/**
 * A turn's header, well under 100 tokens: the local date and time, and what started the turn. Each
 * file that changed since the conversation's instructions were written adds one line, once.
 */
/** A moment as the person reads it: "Sunday 29 November 2026, 17:04". */
const localMoment = (moment: Date, timeZone: string) => {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone,
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(moment)
      .map((part) => [part.type, part.value]),
  );
  return `${parts.weekday} ${parts.day} ${parts.month} ${parts.year}, ${parts.hour}:${parts.minute}`;
};

export function renderTurnHeader(input: {
  readonly now: Date;
  readonly timeZone: string;
  readonly trigger: TurnTrigger | undefined;
  readonly changed?: ReadonlyArray<{ readonly file: string; readonly path: string }>;
  /** The turn starts a fresh session: idle since `idleSince` (ISO), or as the person asked. */
  readonly fresh?: { readonly reason: "idle" | "asked"; readonly idleSince: string | null };
  /** It can look up the company's knowledge in Patchy, where facts and preferences are kept. */
  readonly looksUpKnowledge?: boolean;
  /**
   * What MEMORY.md is for changed since the instructions it started with, because the company's
   * knowledge became its home for facts, or stopped being so.
   */
  readonly memoryFor?: { readonly savesKnowledge: boolean };
}): string {
  const now = `${localMoment(input.now, input.timeZone)} (${input.timeZone})`;
  const name =
    input.trigger?.kind === "person" && input.trigger.name !== null
      ? personName(input.trigger.name)
      : "";
  const from =
    input.trigger === undefined
      ? ""
      : input.trigger.kind === "schedule"
        ? " From: a schedule, not the person typing."
        : ` From: ${name || "the person"}, in this chat.`;
  const fresh = input.fresh;
  const why =
    fresh === undefined
      ? undefined
      : fresh.reason === "idle" && fresh.idleSince !== null
        ? `this conversation sat idle since ${localMoment(new Date(fresh.idleSince), input.timeZone)}`
        : "the person asked to start fresh";
  return [
    `[Now: ${now}.${from}]`,
    ...(why === undefined
      ? []
      : [
          `[A fresh session: ${why}, so its earlier messages aren't with you. For what came before, rely on ${MEMORY_FILE}${input.looksUpKnowledge === true ? " and search_company_knowledge" : ""}, not on recall.]`,
        ]),
    ...(input.memoryFor === undefined
      ? []
      : [
          `[What ${MEMORY_FILE} is for changed since your instructions were written, and this applies from now on. It is ${memoryPurpose(input.memoryFor.savesKnowledge)}]`,
        ]),
    ...(input.changed ?? []).map(
      ({ file, path }) =>
        `[Before you answer, read ${path} again: ${file} changed since your instructions were written, and what it says now applies. If you just made this change yourself, there is nothing to do.]`,
    ),
  ].join("\n");
}

/** What started a message's turn, from how the base recorded it. */
export function triggerOf(message: {
  readonly createdBy: string;
  readonly scheduledTaskId?: string | undefined;
}): TurnTrigger | undefined {
  if (message.scheduledTaskId !== undefined) return { kind: "schedule" };
  return message.createdBy === "user" ? { kind: "person", name: null } : undefined;
}

export const localTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
export const wallClock = () => new Date();
