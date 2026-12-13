// Patchy prototype: a Patchy page full-window, opened from the sidebar when no conversation is open
// (`?url=`), or an assistant's profile (`?assistant=`).
import {
  useConnectedEnvironmentIds,
  useEnvironmentIdentities,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { createFileRoute } from "@tanstack/react-router";

import { PatchyAssistantProfile, AssistantUnavailable } from "../patchy/PatchyAssistantProfile";
import { PatchyFirstOpen } from "../patchy/PatchyFirstOpen";
import { PatchyFullPage } from "../patchy/PatchyFullPage";

function PatchyRouteView() {
  const { url = "", assistant, computer, setup } = Route.useSearch();
  const navigate = Route.useNavigate();
  const primary = usePrimaryEnvironmentId();
  const computers = useEnvironmentIdentities();
  const connected = useConnectedEnvironmentIds();
  const environmentId =
    computer === undefined
      ? primary
      : (computers.find((c) => c.environmentId === computer)?.environmentId ?? null);
  if (setup && (environmentId === null || !connected.includes(environmentId))) {
    return <AssistantUnavailable offline error={null} />;
  }
  if (setup && environmentId !== null)
    return (
      <PatchyFirstOpen
        key={environmentId}
        host={environmentId}
        onDone={async () => {
          await navigate({ to: "/" });
          return true;
        }}
      />
    );
  if (assistant !== undefined) {
    return (
      <PatchyAssistantProfile
        key={JSON.stringify([environmentId, assistant])}
        environmentId={environmentId}
        assistantId={assistant}
      />
    );
  }
  return <PatchyFullPage key={url} url={url} />;
}

export const Route = createFileRoute("/_chat/patchy")({
  validateSearch: (
    raw: Record<string, unknown>,
  ): { url?: string; assistant?: string; computer?: string; setup?: boolean } => ({
    ...(typeof raw.computer === "string" ? { computer: raw.computer } : {}),
    ...(raw.setup === true ? { setup: true } : {}),
    ...(typeof raw.url === "string" ? { url: raw.url } : {}),
    ...(typeof raw.assistant === "string" ? { assistant: raw.assistant } : {}),
  }),
  component: PatchyRouteView,
});
