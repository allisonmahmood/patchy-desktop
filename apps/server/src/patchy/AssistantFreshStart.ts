// Patchy prototype: when a person's message to an assistant's conversation starts a fresh session in
// that conversation. The assistants service asks this as the base takes the message in, and records
// the reset; the base's own fresh start (`freshContext`) does the rest.
import type { OrchestrationV2ThreadShell } from "@patchy-desktop/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

import { isSlashCommandMessage } from "../orchestration-v2/ContextHandoffDelivery.ts";
import type { AssistantMessage } from "./AssistantRegistry.ts";

export type FreshStartReason = "idle" | "asked";

export interface FreshStart {
  readonly reason: FreshStartReason;
  /** The conversation's last activity, for an idle reset. */
  readonly idleSince: DateTime.Utc | null;
}

type ConversationShell = Pick<
  OrchestrationV2ThreadShell,
  | "latestRunId"
  | "status"
  | "activityRunStatus"
  | "pendingRuntimeRequest"
  | "pendingBackgroundTasks"
  | "latestUserMessageAt"
  | "latestRunRequestedAt"
  | "latestRunStartedAt"
  | "latestRunCompletedAt"
  | "archivedAt"
  | "deletedAt"
>;

const GOING = new Set(["preparing", "queued", "starting", "running", "waiting"]);

/**
 * Never while anything waits or runs: an approval or a question open, a run going or queued, or
 * background work (the base refuses a fresh start then, and a reset mid-task would lose it).
 */
function conversationBusy(thread: ConversationShell): boolean {
  return (
    thread.pendingRuntimeRequest !== null ||
    (thread.activityRunStatus ?? null) !== null ||
    GOING.has(thread.status) ||
    (thread.pendingBackgroundTasks?.length ?? 0) > 0
  );
}

/** The conversation's last message, run start or run end. */
export function idleSince(thread: ConversationShell): DateTime.Utc | null {
  const times = [
    thread.latestUserMessageAt,
    thread.latestRunRequestedAt,
    thread.latestRunStartedAt,
    thread.latestRunCompletedAt,
  ].filter((time): time is DateTime.Utc => time != null);
  return times.length === 0 ? null : times.reduce((later, time) => DateTime.max(later, time));
}

/**
 * Whether this message starts its turn fresh, and why. The composer's own fresh start already asks
 * for one (`asked`); otherwise, only a new turn on a quiet conversation that has had one before:
 * `asked` when the person armed it, `idle` once it sat idle for at least the assistant's limit.
 */
export function freshStartFor(input: {
  readonly message: AssistantMessage;
  readonly thread: ConversationShell | null;
  readonly idleResetMinutes: number | null;
  readonly armed: boolean;
  readonly now: DateTime.Utc;
}): FreshStart | null {
  const { message, thread } = input;
  if (message.createdBy !== "user" || message.scheduledTaskId !== undefined) return null;
  if (message.freshContext === true) return { reason: "asked", idleSince: null };
  if (thread === null || thread.archivedAt !== null || thread.deletedAt !== null) return null;
  if (thread.latestRunId === null || conversationBusy(thread)) return null;
  const mode = message.dispatchMode.type;
  if (mode === "steer_active" || mode === "restart_active") return null;
  // A command (`/compact`, a skill) acts on the session as it is. The base's own check tells a
  // command from a message that opens with a path.
  if (isSlashCommandMessage({ role: "user", text: message.text })) return null;
  if (input.armed) return { reason: "asked", idleSince: null };
  const since = idleSince(thread);
  if (input.idleResetMinutes === null || since === null) return null;
  const idleMs = DateTime.toEpochMillis(input.now) - DateTime.toEpochMillis(since);
  return idleMs >= input.idleResetMinutes * 60_000 ? { reason: "idle", idleSince: since } : null;
}
