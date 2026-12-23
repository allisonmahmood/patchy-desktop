// Patchy prototype: the wire contract for assistants. An assistant is one continuous conversation
// (a thread of the base app) with its own folder of plain files, and a record of what it can reach.
// The server keeps it in `assistants.sqlite` and `<home>/assistants/<id>/` (apps/server/src/patchy).
import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { RuntimeMode } from "./providerPolicy.ts";

export const PATCHY_ASSISTANT_WS_METHODS = {
  listAssistants: "patchy.listAssistants",
  getAssistant: "patchy.getAssistant",
  createAssistant: "patchy.createAssistant",
  updateAssistant: "patchy.updateAssistant",
  readAssistantPicture: "patchy.readAssistantPicture",
  archiveAssistant: "patchy.archiveAssistant",
  restoreAssistant: "patchy.restoreAssistant",
  deleteAssistant: "patchy.deleteAssistant",
  readAssistantFile: "patchy.readAssistantFile",
  writeAssistantFile: "patchy.writeAssistantFile",
  listAssistantSkills: "patchy.listAssistantSkills",
  getAssistantReach: "patchy.getAssistantReach",
  setAssistantReach: "patchy.setAssistantReach",
  startAssistantFresh: "patchy.startAssistantFresh",
  cancelAssistantFreshStart: "patchy.cancelAssistantFreshStart",
  listAssistantResets: "patchy.listAssistantResets",
} as const;

/** Immutable, and the name of the assistant's folder. Never a name or a handle. */
export const AssistantId = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
);
export type AssistantId = typeof AssistantId.Type;

/** 1 to 60 characters on one line: it goes into every session's instructions. */
export const AssistantName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(60),
  Schema.makeFilter((name: string) =>
    /[\p{Cc}\p{Zl}\p{Zp}]/u.test(name) ? "A name is one line, without control characters." : true,
  ),
);
/** Legacy short labels. Picture keys are longer and can only be assigned by the host. */
export const AssistantAvatar = TrimmedNonEmptyString.check(Schema.isMaxLength(64));

/** A square PNG thumbnail, up to 256 px. Even uncompressible RGBA fits in 384 KiB of base64. */
export const AssistantPicture = Schema.Struct({
  png: Schema.String.check(Schema.isMaxLength(384 * 1024), Schema.isBase64()),
});
export type AssistantPicture = typeof AssistantPicture.Type;
export const AssistantPictureKey = Schema.String.check(Schema.isPattern(/^png:[0-9a-f]{64}$/));
export const AssistantPictureRef = Schema.Struct({ id: AssistantId, avatar: AssistantPictureKey });
export type AssistantPictureRef = typeof AssistantPictureRef.Type;

/** How long its conversation may sit idle before a message starts fresh: 1 minute to 30 days. */
export const AssistantIdleResetMinutes = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 30 * 24 * 60 }),
);

export const Assistant = Schema.Struct({
  id: AssistantId,
  name: Schema.String,
  avatar: Schema.NullOr(Schema.String),
  /** The default assistant on this computer is listed first. */
  isDefault: Schema.Boolean,
  /**
   * Its conversation, a thread of the base app whose working folder is `folder`. Null only while
   * that thread is being made, or remade by the start-up repair after a crash.
   */
  threadId: Schema.NullOr(ThreadId),
  /** `<home>/assistants/<id>`: IDENTITY.md, MEMORY.md, skills/<slug>/SKILL.md. */
  folder: Schema.String,
  createdAt: Schema.String,
  archivedAt: Schema.NullOr(Schema.String),
  /** Why its folder or conversation couldn't be repaired, in a few plain words; null when fine. */
  problem: Schema.NullOr(Schema.String),
  /**
   * A message the person sends after the conversation sat idle this long starts a fresh session in
   * the same conversation; null never does.
   */
  idleResetMinutes: Schema.NullOr(Schema.Int),
  /** A null override follows the conversation for work or the host's Watchman for checks. */
  backgroundModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  /** A separate permission choice for jobs. Null follows chat, which always sets the ceiling. */
  backgroundRuntimeMode: Schema.optionalKey(Schema.NullOr(RuntimeMode)),
  watchmanModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  /**
   * The person asked to start fresh (`startAssistantFresh`) and no message has used it yet. Their
   * next message that can start fresh claims it; a claim whose run never reaches the agent gives it
   * back. Cancelling reaches only an unused ask: a message already sent fresh stays fresh.
   */
  freshStartArmed: Schema.Boolean,
});
export type Assistant = typeof Assistant.Type;

// Auto and Auto-accept edits are not ordered. OpenCode Auto asks before edits, for example.
function commonMode(left: RuntimeMode, right: RuntimeMode): RuntimeMode {
  if (left === right || right === "full-access") return left;
  if (left === "full-access") return right;
  return "approval-required";
}

/** A different provider can use its own permissions only under a Full access chat. */
export function assistantBackgroundMode(input: {
  readonly chat: RuntimeMode;
  readonly choice: RuntimeMode | null;
  readonly differentProvider: boolean;
  readonly plan: boolean;
  readonly stored?: RuntimeMode;
}): RuntimeMode {
  const { chat, choice, differentProvider, plan, stored } = input;
  if (differentProvider && (plan || chat !== "full-access")) return "approval-required";
  const allowed = commonMode(chat, choice ?? chat);
  return stored === undefined ? allowed : commonMode(allowed, stored);
}

export const AssistantRef = Schema.Struct({ id: AssistantId });

export const CreateAssistantInput = Schema.Struct({
  name: AssistantName,
  /**
   * First open: made the default when none exists; otherwise nothing is made and the existing
   * default is answered, so two windows naming one at once end with one default.
   */
  asDefault: Schema.optionalKey(Schema.Literal(true)),
  avatar: Schema.optionalKey(AssistantAvatar),
  /** The conversation's model; the app's default model when absent. */
  modelSelection: Schema.optionalKey(ModelSelection),
});
export type CreateAssistantInput = typeof CreateAssistantInput.Type;

/** Only supplied fields change. Null clears an override or disables the idle limit. */
export const UpdateAssistantInput = Schema.Struct({
  id: AssistantId,
  name: Schema.optionalKey(AssistantName),
  avatar: Schema.optionalKey(Schema.NullOr(Schema.Union([AssistantAvatar, AssistantPicture]))),
  idleResetMinutes: Schema.optionalKey(Schema.NullOr(AssistantIdleResetMinutes)),
  backgroundModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  /** A separate permission choice for jobs. Null follows chat, which always sets the ceiling. */
  backgroundRuntimeMode: Schema.optionalKey(Schema.NullOr(RuntimeMode)),
  watchmanModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
});
export type UpdateAssistantInput = typeof UpdateAssistantInput.Type;

export const AssistantFileName = Schema.Literals(["IDENTITY.md", "MEMORY.md"]);
export type AssistantFileName = typeof AssistantFileName.Type;

export const AssistantFileRef = Schema.Struct({ id: AssistantId, file: AssistantFileName });

/** A file's text and the SHA-256 of it; a missing file reads as empty. */
export const AssistantFile = Schema.Struct({
  content: Schema.String,
  hash: Schema.String,
});
export type AssistantFile = typeof AssistantFile.Type;

/** The most an assistant's instructions or memory may hold to be read or saved here, in UTF-8 bytes. */
export const ASSISTANT_FILE_MAX_BYTES = 256 * 1024;

/**
 * Refused with `stale_file` unless the file still has `expectedHash`, so an agent's edit isn't lost,
 * and with `invalid` past ASSISTANT_FILE_MAX_BYTES.
 */
export const WriteAssistantFileInput = Schema.Struct({
  id: AssistantId,
  file: AssistantFileName,
  content: Schema.String,
  expectedHash: Schema.String,
});
export type WriteAssistantFileInput = typeof WriteAssistantFileInput.Type;

export const AssistantSkill = Schema.Struct({
  /** Its folder under skills/. */
  slug: Schema.String,
  name: Schema.String,
  description: Schema.String,
  path: Schema.String,
});
export type AssistantSkill = typeof AssistantSkill.Type;

export const AssistantSkillList = Schema.Struct({ skills: Schema.Array(AssistantSkill) });
export type AssistantSkillList = typeof AssistantSkillList.Type;

/**
 * How far an assistant reaches a connection (Patchy is one): not at all, its read-only tools (a
 * tool that doesn't declare itself read-only counts as a change), or every tool.
 */
export const AssistantReachLevel = Schema.Literals(["off", "read", "all"]);
export type AssistantReachLevel = typeof AssistantReachLevel.Type;

/** One server or skill the base's tools layer knows, and whether this assistant reaches it. */
export const AssistantReachEntry = Schema.Struct({
  name: Schema.String,
  /** A server's command line or URL, never a secret; a skill's description. */
  summary: Schema.String,
  /** `builtin` is Patchy itself; `settings` and `project` are servers the app injects. */
  definedBy: Schema.Literals(["builtin", "settings", "project", "provider"]),
  /** Whether it reaches it at all; for a connection, any level but `off`. */
  enabled: Schema.Boolean,
  /** A connection's level (Patchy's); absent for a plain server or a skill. */
  level: Schema.optionalKey(AssistantReachLevel),
});
export type AssistantReachEntry = typeof AssistantReachEntry.Type;

export const AssistantReach = Schema.Struct({
  mcpServers: Schema.Array(AssistantReachEntry),
  skills: Schema.Array(AssistantReachEntry),
  /**
   * False while the record waits for the conversation (or a thread of its family) to finish its
   * current work: it is kept and applied as soon as the thread is idle ("Applies on next turn").
   */
  applied: Schema.Boolean,
  /**
   * What read-only and off take away on its agent: `everything`, or only Patchy's tools
   * (`patchy-tools`) on an agent whose shell keeps the signed-in `patchy` command (Pi, Muse, Cursor,
   * a local OpenCode), where shell commands can still change company data.
   */
  readOnlyCovers: Schema.Literals(["everything", "patchy-tools"]),
});
export type AssistantReach = typeof AssistantReach.Type;

/**
 * Switches by name, as in a thread's tool overrides; names left out keep their setting. A
 * connection's switch (`patchy: true`) is its level `all`, off is `off`; `connections` sets a
 * level by name and wins over a switch for the same name.
 */
export const SetAssistantReachInput = Schema.Struct({
  id: AssistantId,
  mcpServers: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, Schema.Boolean)),
  skills: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, Schema.Boolean)),
  connections: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, AssistantReachLevel)),
});
export type SetAssistantReachInput = typeof SetAssistantReachInput.Type;

/**
 * A point where the conversation started a fresh session: before the message `messageId`, the first
 * of run `runId`, listed once that run reached the agent. `idle`: it had sat idle since `idleSince`
 * past the assistant's limit; `asked`: the person asked (`startAssistantFresh`, or the composer's own
 * fresh start). The newest 200 are kept.
 */
export const AssistantReset = Schema.Struct({
  messageId: Schema.String,
  runId: Schema.String,
  reason: Schema.Literals(["idle", "asked"]),
  /** When the fresh run started. */
  at: Schema.String,
  /** The conversation's last activity before it, when the reset claimed that quiet interval. */
  idleSince: Schema.NullOr(Schema.String),
});
export type AssistantReset = typeof AssistantReset.Type;

/** Oldest first. */
export const AssistantResetList = Schema.Struct({ resets: Schema.Array(AssistantReset) });
export type AssistantResetList = typeof AssistantResetList.Type;

export const AssistantList = Schema.Struct({
  /** Absent on hosts that only understand short avatar labels. */
  supportsPictures: Schema.optionalKey(Schema.Literal(true)),
  /** The default first, then by creation; archived ones included, with `archivedAt` set. */
  assistants: Schema.Array(Assistant),
});
export type AssistantList = typeof AssistantList.Type;

export class PatchyAssistantError extends Schema.TaggedError<PatchyAssistantError>()(
  "PatchyAssistantError",
  {
    reason: Schema.Literals([
      "not_found",
      /** This action is unavailable for the default assistant. */
      "default_assistant",
      /** The file changed since it was read; `currentHash` is what it has now. */
      "stale_file",
      /** The assistant is archived: restore it first. */
      "archived",
      /** A run of the schedule is still going: cancel it, or wait. */
      "busy",
      /** The request doesn't make sense as asked, as `message` says. */
      "invalid",
      "failed",
    ]),
    message: Schema.String,
    currentHash: Schema.optionalKey(Schema.String),
  },
) {}

const errors = Schema.Union([PatchyAssistantError, EnvironmentAuthorizationError]);
const M = PATCHY_ASSISTANT_WS_METHODS;

export const PATCHY_ASSISTANT_RPCS = [
  Rpc.make(M.listAssistants, { payload: Schema.Struct({}), success: AssistantList, error: errors }),
  Rpc.make(M.getAssistant, { payload: AssistantRef, success: Assistant, error: errors }),
  Rpc.make(M.createAssistant, { payload: CreateAssistantInput, success: Assistant, error: errors }),
  Rpc.make(M.updateAssistant, { payload: UpdateAssistantInput, success: Assistant, error: errors }),
  Rpc.make(M.readAssistantPicture, {
    payload: AssistantPictureRef,
    success: Schema.NullOr(AssistantPicture),
    error: errors,
  }),
  Rpc.make(M.archiveAssistant, { payload: AssistantRef, success: Assistant, error: errors }),
  Rpc.make(M.restoreAssistant, { payload: AssistantRef, success: Assistant, error: errors }),
  Rpc.make(M.deleteAssistant, { payload: AssistantRef, success: Schema.Struct({}), error: errors }),
  Rpc.make(M.readAssistantFile, {
    payload: AssistantFileRef,
    success: AssistantFile,
    error: errors,
  }),
  Rpc.make(M.writeAssistantFile, {
    payload: WriteAssistantFileInput,
    success: AssistantFile,
    error: errors,
  }),
  Rpc.make(M.listAssistantSkills, {
    payload: AssistantRef,
    success: AssistantSkillList,
    error: errors,
  }),
  Rpc.make(M.getAssistantReach, { payload: AssistantRef, success: AssistantReach, error: errors }),
  Rpc.make(M.setAssistantReach, {
    payload: SetAssistantReachInput,
    success: AssistantReach,
    error: errors,
  }),
  Rpc.make(M.startAssistantFresh, { payload: AssistantRef, success: Assistant, error: errors }),
  Rpc.make(M.cancelAssistantFreshStart, {
    payload: AssistantRef,
    success: Assistant,
    error: errors,
  }),
  Rpc.make(M.listAssistantResets, {
    payload: AssistantRef,
    success: AssistantResetList,
    error: errors,
  }),
] as const;
