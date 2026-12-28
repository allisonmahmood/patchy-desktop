// Patchy prototype: the profile's "When it runs": schedules with a switch (pause, resume) and Edit,
// Add a schedule, a line with Run now for missed occurrences, and the last ten runs. The form
// (`client-runtime/patchy/schedules`): a time on chosen days or once, running a skill or an instruction.
import { mSource as m, T, msg, useGT } from "gt-react";
import { squashAtomCommandFailure } from "@patchy-desktop/client-runtime/state/runtime";
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import type { ModelSelection } from "@patchy-desktop/contracts/modelSelection";
import type {
  Assistant,
  AssistantMissedRuns,
  AssistantRun,
  AssistantSchedule,
} from "@patchy-desktop/contracts/patchy";
import { ClockIcon, PencilIcon, PlayIcon, PlusIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  assistantRunsQuery,
  assistantSchedulesQuery,
  assistantSkillsQuery,
  createAssistantSchedule,
  deleteAssistantSchedule,
  pauseAssistantSchedule,
  resumeAssistantSchedule,
  runAssistantScheduleNow,
  updateAssistantSchedule,
  usePatchyClock,
} from "./patchyAssistants";
import { ScheduleCheck } from "./PatchyScheduleCheck";
import { CancelRunButton } from "./PatchyToday";
import { runResult, scheduleWhen } from "@patchy-desktop/client-runtime/patchy/profile";
import {
  draftOf,
  newScheduleDraft,
  savedDraft,
  type ScheduleDraft,
  scheduleTitle,
} from "@patchy-desktop/client-runtime/patchy/schedules";
import { checkRecovered, missedLine } from "@patchy-desktop/client-runtime/patchy/today";

const RUNS_SHOWN = 10;
const ROW =
  "flex min-h-11 items-center gap-2.5 border-t border-border px-3 py-1.5 first:border-t-0";
const DAY_LETTERS = ["S", "M", "T", "W", "T", "F", "S"] as const;
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** The Select's value for "an instruction I write", never a skill's slug (slugs have no spaces). */
const INSTRUCTION = "instruction:";

const failureText = (result: Parameters<typeof squashAtomCommandFailure>[0]) => {
  const failure = squashAtomCommandFailure(result);
  return failure instanceof Error ? failure.message : m(msg("Something went wrong. Try again."));
};

const localTimeZone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone;

type Editing = { readonly kind: "new" } | { readonly kind: "edit"; readonly id: string } | null;

export function WhenItRuns(props: {
  readonly assistant: Assistant;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const { assistant, environmentId } = props;
  const clock = usePatchyClock();
  const settings = useEnvironmentSettings(environmentId);
  const listed = useEnvironmentQuery(
    assistantSchedulesQuery({ environmentId, input: { assistantId: assistant.id } }),
  );
  // Missed records aren't runs: asked for a few more, so ten runs show after they are left out.
  const runs = (
    useEnvironmentQuery(
      assistantRunsQuery({
        environmentId,
        input: { assistantId: assistant.id, limit: RUNS_SHOWN * 2 },
      }),
    ).data?.runs ?? []
  )
    .filter((run) => run.status !== "missed")
    .slice(0, RUNS_SHOWN);
  const [editing, setEditing] = useState<Editing>(null);
  const schedules = listed.data?.schedules ?? null;
  const timeZone = listed.data?.timeZone ?? localTimeZone();
  const archived = assistant.archivedAt !== null;
  if (schedules === null) return null;
  const formProps = {
    assistant,
    environmentId,
    timeZone,
    onDone: () => {
      setEditing(null);
      listed.refresh();
    },
  };
  return (
    <>
      {timeZone !== localTimeZone() ? (
        <p className="text-xs text-muted-foreground">{gt`Schedule times in ${{ timeZone }}`}</p>
      ) : null}
      {schedules.length === 0 && editing?.kind !== "new" ? (
        <p className="text-sm text-muted-foreground">
          <T>No schedule. It works when you ask.</T>
        </p>
      ) : null}
      {schedules.length > 0 ? (
        <ul className="flex flex-col rounded-lg border border-border bg-card text-sm">
          {schedules.map((schedule) =>
            editing?.kind === "edit" && editing.id === schedule.id ? (
              <li key={schedule.id} className="border-t border-border p-3 first:border-t-0">
                <ScheduleForm {...formProps} schedule={schedule} />
              </li>
            ) : (
              <ScheduleRow
                key={schedule.id}
                schedule={schedule}
                watchman={assistant.watchmanModelSelection ?? settings.watchmanModelSelection}
                timeZone={timeZone}
                environmentId={environmentId}
                archived={archived}
                onEdit={
                  editing === null ? () => setEditing({ kind: "edit", id: schedule.id }) : null
                }
                onChange={listed.refresh}
              />
            ),
          )}
        </ul>
      ) : null}
      {editing?.kind === "new" ? (
        <div className="rounded-lg border border-border bg-card p-3">
          <ScheduleForm {...formProps} schedule={null} />
        </div>
      ) : archived ? null : (
        <div>
          <Button
            size="sm"
            variant="ghost"
            className="-ms-2"
            disabled={editing !== null}
            onClick={() => setEditing({ kind: "new" })}
          >
            <PlusIcon className="size-3.5" />
            <T>Add a schedule</T>
          </Button>
        </div>
      )}
      {archived
        ? null
        : schedules.flatMap((schedule) =>
            schedule.missed === null
              ? []
              : [
                  <MissedLine
                    key={`${schedule.id}:${schedule.missed.runId}:${schedule.missed.count}`}
                    schedule={schedule}
                    missed={schedule.missed}
                    timeZone={timeZone}
                    environmentId={environmentId}
                    onChange={listed.refresh}
                  />,
                ],
          )}
      {runs.length > 0 ? (
        <ol className="flex flex-col text-sm">
          {runs.map((run) => (
            <li
              key={run.id}
              className={`flex gap-3 border-t border-border px-0.5 py-1.5 first:border-t-0 ${
                run.status === "attention"
                  ? "text-foreground"
                  : (run.status === "failed" || run.status === "timed_out") &&
                      !checkRecovered(
                        run,
                        schedules.find((schedule) => schedule.id === run.scheduleId)?.lastCheck,
                      )
                    ? "text-destructive"
                    : "text-muted-foreground"
              }`}
            >
              <span className="w-28 shrink-0 text-secondary-foreground tabular-nums">
                {new Date(run.startedAt).toLocaleString(clock.locale, {
                  timeZone,
                  weekday: "short",
                  hour: "numeric",
                  minute: "2-digit",
                  ...(clock.hour12 === undefined ? {} : { hour12: clock.hour12 }),
                })}
              </span>
              <span className="min-w-0 flex-1 truncate">
                {runResult(run, { ...clock, timeZone })}
                <span className="text-muted-foreground"> · {run.scheduleTitle}</span>
              </span>
              {/* Stopped by a usage limit, it can wait for days, and no card asks for an answer. */}
              {run.resumeAt === undefined ? null : (
                <CancelPausedRun environmentId={environmentId} runId={run.id} />
              )}
            </li>
          ))}
        </ol>
      ) : null}
    </>
  );
}

function CancelPausedRun(props: {
  readonly environmentId: EnvironmentId;
  readonly runId: AssistantRun["id"];
}) {
  const [stopping, setStopping] = useState(false);
  return <CancelRunButton {...props} stopping={stopping} onCancelling={setStopping} />;
}

function ScheduleRow(props: {
  readonly watchman: ModelSelection | null;
  readonly timeZone: string;
  readonly schedule: AssistantSchedule;
  readonly environmentId: EnvironmentId;
  readonly archived: boolean;
  readonly onEdit: (() => void) | null;
  readonly onChange: () => void;
}) {
  const gt = useGT();
  const { schedule, environmentId } = props;
  const clock = usePatchyClock();
  const pause = useAtomCommand(pauseAssistantSchedule, { reportFailure: false });
  const resume = useAtomCommand(resumeAssistantSchedule, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const toggle = async (on: boolean) => {
    setBusy(true);
    const result = await (on ? resume : pause)({ environmentId, input: { id: schedule.id } });
    setBusy(false);
    props.onChange();
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: on ? gt`Couldn't turn it back on` : gt`Couldn't pause it`,
        description: failureText(result),
      });
    }
  };
  return (
    <li className={schedule.check ? `${ROW} items-start [&>button]:mt-0.5 [&>svg]:mt-1` : ROW}>
      <ClockIcon className="size-3.5 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <b className="block truncate font-semibold">{schedule.title}</b>
        <span className="block text-xs text-muted-foreground">
          {scheduleWhen(schedule.when, { ...clock, timeZone: props.timeZone })}
        </span>
        {schedule.problem === null ? null : (
          <span className="block text-xs text-warning">{schedule.problem}</span>
        )}
        {schedule.check ? (
          <ScheduleCheck
            check={schedule.check}
            clock={{ ...clock, timeZone: props.timeZone }}
            status={schedule.lastCheck}
            currentModel={props.watchman}
          />
        ) : null}
      </div>
      {props.onEdit === null ? null : (
        <Button size="icon-xs" variant="ghost" aria-label={gt`Edit`} onClick={props.onEdit}>
          <PencilIcon />
        </Button>
      )}
      {schedule.state === "done" ? (
        <span className="text-xs text-muted-foreground">
          <T>Done</T>
        </span>
      ) : (
        <Switch
          aria-label={gt`${{ title: schedule.title }} schedule`}
          checked={schedule.state === "scheduled"}
          disabled={busy || props.archived}
          onCheckedChange={(on) => void toggle(on)}
        />
      )}
    </li>
  );
}

/** One schedule's missed occurrences, with Run now as the line showed them. */
function MissedLine(props: {
  readonly schedule: AssistantSchedule;
  readonly missed: AssistantMissedRuns;
  readonly timeZone: string;
  readonly environmentId: EnvironmentId;
  readonly onChange: () => void;
}) {
  const gt = useGT();
  const clock = usePatchyClock();
  const run = useAtomCommand(runAssistantScheduleNow, { reportFailure: false });
  const [starting, setStarting] = useState(false);
  const { runId, firstAt, lastAt, count } = props.missed;
  return (
    <p className="flex items-center gap-2.5 rounded-lg bg-warning-surface px-3 py-2 text-sm text-warning-foreground">
      <span className="min-w-0 flex-1">
        {props.schedule.title}: {missedLine(props.missed, { ...clock, timeZone: props.timeZone })}.
      </span>
      <Button
        size="xs"
        variant="outline"
        disabled={starting || (!!props.schedule.check && props.schedule.state !== "scheduled")}
        onClick={async () => {
          setStarting(true);
          const result = await run({
            environmentId: props.environmentId,
            input: { id: props.schedule.id, ifMissed: { runId, firstAt, lastAt, count } },
          });
          props.onChange();
          setStarting(false);
          if (result._tag === "Failure") {
            toastManager.add({
              type: "error",
              title: gt`Couldn't run it now`,
              description: failureText(result),
            });
          }
        }}
      >
        <PlayIcon className="size-3" />
        {starting ? gt`Running` : gt`Run now`}
      </Button>
    </p>
  );
}

/**
 * Making or editing a schedule: what it does (a skill, or an instruction), and when (a time on
 * chosen days, or once). Save sends it; Cancel drops the draft; an existing one can be deleted after
 * one confirmation. Times are the computer's own clock (`timeZone`, the server's, the same computer).
 */
function ScheduleForm(props: {
  readonly assistant: Assistant;
  readonly environmentId: EnvironmentId;
  readonly timeZone: string;
  readonly schedule: AssistantSchedule | null;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const { assistant, environmentId, timeZone, schedule } = props;
  const skills =
    useEnvironmentQuery(assistantSkillsQuery({ environmentId, input: { id: assistant.id } })).data
      ?.skills ?? [];
  const create = useAtomCommand(createAssistantSchedule, { reportFailure: false });
  const update = useAtomCommand(updateAssistantSchedule, { reportFailure: false });
  const remove = useAtomCommand(deleteAssistantSchedule, { reportFailure: false });
  const [draft, setDraft] = useState<ScheduleDraft>(() =>
    schedule === null
      ? newScheduleDraft(new Date(), timeZone, null)
      : draftOf(schedule, new Date(), timeZone),
  );
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const change = (next: Partial<ScheduleDraft>) => {
    setDraft((current) => ({ ...current, ...next }));
    setProblem(null);
  };
  // A skill the assistant no longer has still shows as chosen, by its slug.
  const skillChoices =
    draft.skill !== null && !skills.some((skill) => skill.slug === draft.skill)
      ? [...skills, { slug: draft.skill, name: draft.skill }]
      : skills;

  const save = async () => {
    const saved = savedDraft(draft, new Date(), timeZone);
    if (!saved.ok) return setProblem(saved.problem);
    const what =
      saved.skill === null ? { instruction: saved.instruction! } : { skill: saved.skill };
    const title = scheduleTitle(saved, skills);
    const { when } = saved;
    setBusy(true);
    // An edit leaves out a time it didn't change (`when` null); a new schedule always has one.
    const result =
      schedule !== null
        ? await update({
            environmentId,
            input: {
              id: schedule.id,
              title,
              ...what,
              ...(when === null ? {} : { when }),
              ...(schedule.revision === undefined ? {} : { ifRevision: schedule.revision }),
            },
          })
        : when !== null
          ? await create({
              environmentId,
              input: { assistantId: assistant.id, when, title, ...what },
            })
          : null;
    setBusy(false);
    if (result === null) return;
    if (result._tag === "Failure") return setProblem(failureText(result));
    props.onDone();
  };

  const deleteIt = async () => {
    if (schedule === null) return;
    setBusy(true);
    const result = await remove({ environmentId, input: { id: schedule.id } });
    setBusy(false);
    if (result._tag === "Failure") {
      setConfirmingDelete(false);
      return setProblem(failureText(result));
    }
    props.onDone();
  };

  return (
    <form
      className="flex flex-col gap-3 text-sm"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-semibold text-muted-foreground">
          <T>What it does</T>
        </span>
        {skills.length > 0 || draft.skill !== null ? (
          <Select
            value={draft.skill ?? INSTRUCTION}
            onValueChange={(value) =>
              change({ skill: value === INSTRUCTION || value === null ? null : String(value) })
            }
          >
            <SelectTrigger size="sm" aria-label={gt`What it does`}>
              <SelectValue>
                {(value: string) =>
                  value === INSTRUCTION
                    ? "Follow an instruction"
                    : (skillChoices.find((skill) => skill.slug === value)?.name ?? value)
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {skillChoices.map((skill) => (
                <SelectItem key={skill.slug} value={skill.slug}>
                  {skill.name}
                </SelectItem>
              ))}
              <SelectItem value={INSTRUCTION}>
                <T>Follow an instruction</T>
              </SelectItem>
            </SelectPopup>
          </Select>
        ) : null}
        {draft.skill === null ? (
          <Textarea
            aria-label={gt`Instruction`}
            placeholder={gt`What should it do?`}
            rows={3}
            maxLength={4000}
            value={draft.instruction}
            onChange={(event) => change({ instruction: event.currentTarget.value })}
          />
        ) : null}
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-semibold text-muted-foreground">
          <T>When</T>
        </span>
        {draft.repeat === "interval" ? (
          <div className="flex flex-wrap items-center gap-2">
            <T>Every</T>
            <Input
              type="number"
              aria-label={gt`Minutes`}
              min={1}
              max={1440}
              step={1}
              className="w-20"
              value={draft.minutes ?? ""}
              onChange={(event) => change({ minutes: event.currentTarget.value })}
            />
            <T>min</T>
            <T>until</T>
            <Input
              type="date"
              aria-label={gt`End date`}
              className="w-auto"
              value={draft.date}
              onChange={(event) => change({ date: event.currentTarget.value })}
            />
            <Input
              type="time"
              aria-label={gt`End time`}
              className="w-auto"
              value={draft.time}
              onChange={(event) => change({ time: event.currentTarget.value })}
            />
          </div>
        ) : (
          <>
            <ToggleGroup
              aria-label={gt`Repeats or once`}
              value={[draft.repeat]}
              onValueChange={(value) => {
                const repeat = value[0];
                if (repeat === "days" || repeat === "once") change({ repeat });
              }}
            >
              <Toggle value="days">
                <T>On days</T>
              </Toggle>
              <Toggle value="once">
                <T>Once</T>
              </Toggle>
            </ToggleGroup>
            <div className="flex flex-wrap items-center gap-2">
              {draft.repeat === "days" ? (
                <ToggleGroup
                  multiple
                  variant="default"
                  aria-label={gt`Days`}
                  value={draft.days.map(String)}
                  onValueChange={(value) => change({ days: value.map(Number) })}
                >
                  {DAY_LETTERS.map((letter, day) => (
                    <Toggle
                      key={DAY_NAMES[day]}
                      value={String(day)}
                      aria-label={DAY_NAMES[day]}
                      className="w-8"
                    >
                      {letter}
                    </Toggle>
                  ))}
                </ToggleGroup>
              ) : (
                <Input
                  type="date"
                  aria-label={gt`Day`}
                  className="w-auto"
                  value={draft.date}
                  onChange={(event) => change({ date: event.currentTarget.value })}
                />
              )}
              <Input
                type="time"
                aria-label={gt`Time`}
                className="w-auto"
                value={draft.time}
                onChange={(event) => change({ time: event.currentTarget.value })}
              />
            </div>
          </>
        )}
        {schedule?.check ? (
          <ScheduleCheck check={schedule.check} clock={{ timeZone }} approval />
        ) : null}
      </div>
      {problem === null ? null : <p className="text-xs text-destructive">{problem}</p>}
      {confirmingDelete && schedule !== null ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="min-w-0 flex-1">
            {gt`Delete ${{ title: schedule.title }}? Its runs and their cards in the conversation go with it.`}
          </span>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            disabled={busy}
            onClick={() => void deleteIt()}
          >
            Delete
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setConfirmingDelete(false)}
          >
            <T>Keep</T>
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" size="sm" disabled={busy}>
            <T>Save</T>
          </Button>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={props.onDone}>
            <T>Cancel</T>
          </Button>
          {schedule === null ? null : (
            <Button
              type="button"
              size="sm"
              variant="ghost-destructive"
              className="ms-auto"
              disabled={busy}
              onClick={() => setConfirmingDelete(true)}
            >
              Delete
            </Button>
          )}
        </div>
      )}
    </form>
  );
}
