import type { ModelSelection } from "@patchy-desktop/contracts/modelSelection";
import type {
  ApprovedAssistantCheck,
  AssistantCheckStatus,
} from "@patchy-desktop/contracts/patchy";
import { getModelSelectionStringOptionValue } from "@patchy-desktop/shared/model";
import * as Equal from "effect/Equal";
import { T, useGT } from "gt-react";
import { type Clock, timeOfDay } from "@patchy-desktop/client-runtime/patchy/today";

function checkedAt(iso: string, clock: Clock) {
  const day = new Date(iso).toLocaleDateString(clock.locale, {
    day: "numeric",
    month: "short",
    timeZone: clock.timeZone,
  });
  return `${day} · ${timeOfDay(iso, clock)}`;
}

/** The grant stays visible on Allow. Code and past checks are only a click away. */
export function ScheduleCheck(props: {
  readonly check: ApprovedAssistantCheck;
  readonly clock: Clock;
  readonly approval?: boolean;
  readonly currentModel?: ModelSelection | null;
  readonly status?: AssistantCheckStatus | undefined;
}) {
  const { check, clock, status } = props;
  const gt = useGT();
  const reads = check.reads ?? [];
  const effort =
    check.model &&
    (getModelSelectionStringOptionValue(check.model, "effort") ??
      getModelSelectionStringOptionValue(check.model, "reasoningEffort"));
  const scope = (
    <>
      {check.account ? (
        <div className="wrap-anywhere">
          {gt`Reads ${{ tools: reads.flatMap((read) => (read.patch ? [`${read.patch}/${read.tool}`] : [])).join(", ") }}`}
          {` · ${check.account.company} · ${check.account.person} · ${check.account.instanceUrl}`}
        </div>
      ) : null}
      {check.connections?.map(({ server, origin }) => (
        <div key={server} className="wrap-anywhere">
          {gt`Reads ${{
            tools: reads
              .filter((read) => read.server === server)
              .map((read) => `${server}/${read.tool}`)
              .join(", "),
          }}`}
          {` · ${origin}`}
        </div>
      ))}
      {check.model ? (
        <div className="wrap-anywhere">
          {gt`Watchman asks “${{ question: check.question }}”`}
          {` · ${[check.model.model, effort, check.destination].filter(Boolean).join(" · ")}`}
        </div>
      ) : null}
    </>
  );
  return (
    <div className="mt-1 min-w-0 space-y-0.5 text-xs text-muted-foreground">
      <div className="wrap-anywhere text-foreground">{check.condition}</div>
      {props.approval ? scope : null}
      {!props.approval && check.model && !Equal.equals(props.currentModel, check.model) ? (
        <div className="wrap-anywhere">{gt`Approved with ${{ model: [check.model.model, effort, check.model.instanceId].filter(Boolean).join(" · ") }}`}</div>
      ) : null}
      {status ? (
        <div className={status.outcome === "held" ? "text-warning" : undefined}>
          {status.reason} · {checkedAt(status.checkedAt, clock)}
        </div>
      ) : null}
      <details>
        <summary className="w-fit cursor-pointer select-none hover:text-foreground">
          <T>View check</T>
        </summary>
        <div className="mt-1.5 space-y-1">
          {!props.approval ? scope : null}
          {status ? (
            <div>
              {status.checks === 1 ? gt`1 check` : gt`${{ count: status.checks }} checks`}
              {" · "}
              {status.modelCalls === 1
                ? gt`1 model call`
                : gt`${{ calls: status.modelCalls }} model calls`}
              {status.outcome === "held" && status.lastSuccessAt
                ? gt` · Last success ${{ time: checkedAt(status.lastSuccessAt, clock) }}`
                : null}
            </div>
          ) : null}
          <pre
            dir="ltr"
            className="max-h-60 overflow-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap text-foreground wrap-anywhere"
          >
            <code>{check.code}</code>
          </pre>
        </div>
      </details>
    </div>
  );
}
