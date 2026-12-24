// The profile's "When it runs": an assistant's schedules, and the form that adds or edits one. What a
// draft means and saves as is shared with the desktop (client-runtime/patchy/schedules). Times are the
// computer's own clock.
import { useAtomValue } from "@effect/atom-react";
import { scheduleWhen } from "@patchy-desktop/client-runtime/patchy/profile";
import {
  draftOf,
  newScheduleDraft,
  savedDraft,
  type ScheduleDraft,
  scheduleTitle as savedTitle,
} from "@patchy-desktop/client-runtime/patchy/schedules";
import {
  runAtomCommand,
  squashAtomCommandFailure,
} from "@patchy-desktop/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@patchy-desktop/contracts/auth";
import type { Assistant, AssistantSchedule } from "@patchy-desktop/contracts/patchy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../i18n/messages.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { useEnvironmentScope } from "../state/server.ts";
import { MenuOverlay } from "../ui/MenuButton.tsx";
import { Pressable } from "../ui/Pressable.tsx";
import { SegmentedControl } from "../ui/SegmentedControl.tsx";
import { useTheme } from "../ui/theme.ts";
import { confirmAlert, dismissKeyboard } from "../ui/uikit.ts";
import { CheckGrant, scheduleTitle, ScheduleZone } from "./cards.tsx";
import { DateTimeField } from "./DateField.tsx";
import { BodyText, Card, Pill, PillRow, reportFailure } from "./parts.tsx";
import {
  assistantSkillsQuery,
  createSchedule,
  deleteSchedule,
  type Hosted,
  pauseSchedule,
  resumeSchedule,
  runScheduleNow,
  schedulesAtom,
  schedulesQuery,
  updateSchedule,
  useReadable,
  useScheduleClock,
} from "./state.ts";

export function PatchySchedules(props: { readonly assistant: Hosted<Assistant> }) {
  const m = useMessages();
  const { assistant } = props;
  const { environmentId, id } = assistant;
  const schedules = useAtomValue(schedulesAtom).filter(
    (schedule) => schedule.environmentId === environmentId && schedule.assistantId === id,
  );
  const readable = useReadable(environmentId);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  /** The schedule being edited, or `new` for one being added. */
  const [editing, setEditing] = useState<AssistantSchedule["id"] | "new" | null>(null);
  if (!readable && schedules.length === 0) {
    return <BodyText muted>{m(msg("Your computer is offline."))}</BodyText>;
  }
  const done = () => setEditing(null);
  return (
    <View layout={{ gap: 20 }}>
      {schedules.length === 0 && editing === null ? (
        <BodyText muted>{m(msg("No schedule. It works when you ask."))}</BodyText>
      ) : null}
      {schedules.map((schedule) =>
        editing === schedule.id ? (
          <ScheduleForm key={schedule.id} assistant={assistant} schedule={schedule} onDone={done} />
        ) : (
          <Schedule
            key={schedule.id}
            schedule={schedule}
            onEdit={canOperate && editing === null ? () => setEditing(schedule.id) : null}
          />
        ),
      )}
      {editing === "new" ? (
        <ScheduleForm assistant={assistant} schedule={null} onDone={done} />
      ) : canOperate && editing === null ? (
        <Pill icon="plus" label={m(msg("Add a schedule"))} onPress={() => setEditing("new")} />
      ) : null}
      <ScheduleZone environmentId={environmentId} />
    </View>
  );
}

function Schedule(props: {
  readonly schedule: Hosted<AssistantSchedule>;
  readonly onEdit: (() => void) | null;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { schedule } = props;
  const { environmentId, id } = schedule;
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const clock = useScheduleClock(environmentId);
  const [busy, setBusy] = useState(false);
  const run = async (
    command: typeof pauseSchedule | typeof resumeSchedule | typeof runScheduleNow,
    failed: string,
  ) => {
    setBusy(true);
    const result = await runAtomCommand(appAtomRegistry, command, { environmentId, input: { id } });
    appAtomRegistry.refresh(schedulesQuery({ environmentId, input: {} }));
    setBusy(false);
    if (result._tag === "Failure") reportFailure(failed, squashAtomCommandFailure(result));
  };
  const paused = schedule.state === "paused";
  const finished = schedule.state === "done";
  return (
    <View layout={{ gap: 4 }}>
      <BodyText bold>{scheduleTitle(schedule.title)}</BodyText>
      <BodyText muted>
        {finished
          ? m(msg({ context: "a schedule that has finished" })`Done`)
          : paused
            ? `${m(msg({ context: "a schedule" })`Paused`)} · ${scheduleWhen(schedule.when, clock)}`
            : scheduleWhen(schedule.when, clock)}
      </BodyText>
      {schedule.problem === null ? null : (
        <Text fontSize={15} lineHeight={21} color={theme.danger} numberOfLines={0}>
          {schedule.problem}
        </Text>
      )}
      {canOperate ? (
        <PillRow>
          {finished ? null : (
            <Pill
              label={m(msg("Run now"))}
              disabled={busy || (paused && schedule.check !== undefined)}
              onPress={() => void run(runScheduleNow, m(msg("Couldn’t run it now.")))}
            />
          )}
          {props.onEdit === null ? null : (
            <Pill
              label={m(msg({ context: "verb, button" })`Edit`)}
              disabled={busy}
              onPress={props.onEdit}
            />
          )}
          {finished ? null : (
            <Pill
              label={
                paused
                  ? m(msg({ context: "verb, turns a schedule back on" })`Turn on`)
                  : m(msg({ context: "verb, pauses a schedule" })`Pause`)
              }
              tone="quiet"
              disabled={busy}
              onPress={() =>
                void (paused
                  ? run(resumeSchedule, m(msg("Couldn’t turn it back on.")))
                  : run(pauseSchedule, m(msg("Couldn’t pause it."))))
              }
            />
          )}
        </PillRow>
      ) : null}
    </View>
  );
}

const localTimeZone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone;
/** The menu's id for an instruction the person writes, never a skill's slug: slugs have no colon. */
const INSTRUCTION = "instruction:";

/** Adding a schedule, or editing `schedule`: what it does (a skill or an instruction), and when. */
function ScheduleForm(props: {
  readonly assistant: Hosted<Assistant>;
  readonly schedule: Hosted<AssistantSchedule> | null;
  readonly onDone: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { assistant, schedule } = props;
  const { environmentId } = assistant;
  const timeZone = useScheduleClock(environmentId).timeZone ?? localTimeZone();
  const skills =
    AsyncResult.getOrElse(
      useAtomValue(assistantSkillsQuery({ environmentId, input: { id: assistant.id } })),
      () => null,
    )?.skills ?? [];
  const [draft, setDraft] = useState<ScheduleDraft>(() =>
    schedule === null
      ? newScheduleDraft(new Date(), timeZone, null)
      : draftOf(schedule, new Date(), timeZone),
  );
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const change = (next: Partial<ScheduleDraft>) => {
    if (busy) return;
    setDraft((current) => ({ ...current, ...next }));
    setProblem(null);
  };
  // A skill the assistant no longer has still shows as chosen, by its slug.
  const choices =
    draft.skill !== null && !skills.some((skill) => skill.slug === draft.skill)
      ? [...skills, { slug: draft.skill, name: draft.skill }]
      : skills;

  const settle = (failure: unknown) => {
    appAtomRegistry.refresh(schedulesQuery({ environmentId, input: {} }));
    setBusy(false);
    if (failure === null) props.onDone();
    else {
      setProblem(
        failure instanceof Error ? failure.message : m(msg("Something went wrong. Try again.")),
      );
    }
  };
  const save = async () => {
    dismissKeyboard();
    const saved = savedDraft(draft, new Date(), timeZone);
    if (!saved.ok) {
      setProblem(saved.problem);
      return;
    }
    const what =
      saved.skill === null ? { instruction: saved.instruction! } : { skill: saved.skill };
    const title = savedTitle(saved, skills);
    const { when } = saved;
    setProblem(null);
    if (schedule !== null) {
      setBusy(true);
      // An edit leaves out a time it didn't change, and is refused if the schedule moved on.
      const input = {
        id: schedule.id,
        title,
        ...what,
        ...(when === null ? {} : { when }),
        ...(schedule.revision === undefined ? {} : { ifRevision: schedule.revision }),
      };
      settle(
        failureOf(
          await runAtomCommand(
            appAtomRegistry,
            updateSchedule,
            { environmentId, input },
            { reportFailure: false },
          ),
        ),
      );
    } else if (when !== null) {
      setBusy(true);
      settle(
        failureOf(
          await runAtomCommand(
            appAtomRegistry,
            createSchedule,
            { environmentId, input: { assistantId: assistant.id, when, title, ...what } },
            { reportFailure: false },
          ),
        ),
      );
    }
  };
  const remove = async () => {
    if (schedule === null) return;
    const confirmed = await confirmAlert({
      title: m(msg`Delete “${{ title: scheduleTitle(schedule.title) }}”?`),
      message: m(msg("Its runs and their cards in the conversation go with it.")),
      confirmTitle: m(msg({ context: "verb, button" })`Delete`),
      destructive: true,
    });
    if (!confirmed) return;
    setBusy(true);
    settle(
      failureOf(
        await runAtomCommand(
          appAtomRegistry,
          deleteSchedule,
          { environmentId, input: { id: schedule.id } },
          { reportFailure: false },
        ),
      ),
    );
  };

  return (
    <Card>
      <Label>{m(msg("What it does"))}</Label>
      {choices.length === 0 ? null : (
        <View layout={{ alignSelf: "flex-start" }}>
          <Pill
            icon="chevron.up.chevron.down"
            label={
              choices.find((skill) => skill.slug === draft.skill)?.name ??
              m(msg("Follow an instruction"))
            }
            disabled={busy}
            onPress={() => {}}
          />
          <MenuOverlay
            accessibilityTitle={m(msg("What it does"))}
            items={[...choices, { slug: INSTRUCTION, name: m(msg("Follow an instruction")) }].map(
              ({ slug, name }) => ({
                id: slug,
                title: name,
                group: "",
                on: slug === (draft.skill ?? INSTRUCTION),
              }),
            )}
            onSelect={(slug) => change({ skill: slug === INSTRUCTION ? null : slug })}
          />
        </View>
      )}
      {draft.skill === null ? (
        <TextInput
          multiline
          defaultValue={draft.instruction}
          placeholder={m(msg("What should it do?"))}
          onBeforeTextChange={(edit) => (busy ? edit.text : edit.proposedText)}
          onTextChanged={(change_) => change({ instruction: change_.text })}
          layout={{ minHeight: 110, padding: 14, borderWidth: 1 }}
          style={{
            background: theme.inputBackground,
            cornerRadius: 14,
            borderColor: theme.inputBorder,
          }}
        />
      ) : null}
      <Label>{m(msg("When"))}</Label>
      {draft.repeat === "interval" ? (
        <IntervalFields draft={draft} onChange={change} />
      ) : (
        <>
          <SegmentedControl
            options={[
              { value: "days" as const, label: m(msg("On days")) },
              { value: "once" as const, label: m(msg({ context: "one-time schedule" })`Once`) },
            ]}
            selected={draft.repeat}
            onSelect={(repeat) => change({ repeat })}
          />
          {draft.repeat === "days" ? (
            <Days days={draft.days} onChange={(days) => change({ days })} />
          ) : null}
          <DateTimeField
            date={draft.repeat === "once" ? draft.date : null}
            time={draft.time}
            onChange={({ date, time }) =>
              change(draft.repeat === "once" ? { date, time } : { time })
            }
          />
        </>
      )}
      {schedule?.check === undefined ? null : <CheckGrant check={schedule.check} />}
      {problem === null ? null : (
        <Text fontSize={15} lineHeight={21} color={theme.danger} numberOfLines={0}>
          {problem}
        </Text>
      )}
      <PillRow>
        <Pill tone="primary" label={m(msg("Save"))} disabled={busy} onPress={() => void save()} />
        <Pill label={m(msg("Cancel"))} disabled={busy} onPress={props.onDone} />
        {schedule === null ? null : (
          <Pill
            tone="quiet"
            label={m(msg({ context: "verb, button" })`Delete`)}
            disabled={busy}
            onPress={() => void remove()}
          />
        )}
      </PillRow>
    </Card>
  );
}

/** Null once a command went through. */
const failureOf = (result: Parameters<typeof squashAtomCommandFailure>[0] | { _tag: "Success" }) =>
  "cause" in result ? squashAtomCommandFailure(result) : null;

function Label(props: { readonly children: string }) {
  const theme = useTheme();
  return (
    <Text fontSize={14} fontWeight="semibold" color={theme.muted}>
      {props.children}
    </Text>
  );
}

const DAY_LETTERS = ["S", "M", "T", "W", "T", "F", "S"] as const;

/** A day's name in the person's language, for VoiceOver. Days count from Sunday. */
const dayName = (day: number) =>
  new Date(Date.UTC(2023, 0, 1 + day)).toLocaleDateString(undefined, {
    weekday: "long",
    timeZone: "UTC",
  });

function Days(props: {
  readonly days: ReadonlyArray<number>;
  readonly onChange: (days: ReadonlyArray<number>) => void;
}) {
  const theme = useTheme();
  return (
    <View layout={{ flexDirection: "row", gap: 6, maxWidth: 380 }}>
      {DAY_LETTERS.map((letter, day) => {
        const on = props.days.includes(day);
        return (
          <Pressable
            key={dayName(day)}
            accessibilityTitle={dayName(day)}
            onPress={() =>
              props.onChange(
                on ? props.days.filter((entry) => entry !== day) : [...props.days, day],
              )
            }
            layout={{
              flex: 1,
              height: 44,
              alignItems: "center",
              justifyContent: "center",
              borderWidth: 1,
            }}
            style={{
              background: on ? theme.primary : theme.card,
              borderColor: on ? theme.primary : theme.border,
              cornerRadius: 12,
            }}
          >
            <Text
              fontSize={16}
              fontWeight="semibold"
              color={on ? theme.primaryForeground : theme.foreground}
            >
              {letter}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** A checked schedule's minutes, and the end it may have. */
function IntervalFields(props: {
  readonly draft: ScheduleDraft;
  readonly onChange: (next: Partial<ScheduleDraft>) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { draft, onChange } = props;
  const ends = draft.date !== "" && draft.time !== "";
  return (
    <>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <BodyText>{m(msg({ context: "every N min" })`Every`)}</BodyText>
        <TextInput
          defaultValue={draft.minutes ?? ""}
          onTextChanged={(change) => onChange({ minutes: change.text })}
          layout={{ width: 80, height: 44, paddingLeft: 14, paddingRight: 14, borderWidth: 1 }}
          style={{
            background: theme.inputBackground,
            cornerRadius: 12,
            borderColor: theme.inputBorder,
          }}
        />
        <BodyText>{m(msg({ context: "every N min" })`min`)}</BodyText>
      </View>
      {ends ? (
        <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
          <BodyText>{m(msg({ context: "until a date" })`until`)}</BodyText>
          <DateTimeField date={draft.date} time={draft.time} onChange={onChange} />
          <Pill
            tone="quiet"
            label={m(msg("No end"))}
            onPress={() => onChange({ date: "", time: "" })}
          />
        </View>
      ) : (
        <Pill
          label={m(msg("Set an end"))}
          onPress={() => {
            const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
            onChange({ date: week, time: "09:00" });
          }}
        />
      )}
    </>
  );
}
