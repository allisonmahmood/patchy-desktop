import { environmentSummaries } from "~/state/presentation";
import { environmentSession } from "~/state/session";

import { createComputerLists } from "@patchy-desktop/client-runtime/patchy/computers";
export type { Hosted } from "@patchy-desktop/client-runtime/patchy/computers";

export const { readableComputers, computerRows } = createComputerLists(
  environmentSummaries,
  environmentSession.sessionStateAtom,
);
