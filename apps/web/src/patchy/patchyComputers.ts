import { environmentSummaries } from "~/state/presentation";
import { environmentSession } from "~/state/session";

import { createComputerLists } from "./patchyComputers.logic";
export type { Hosted } from "./patchyComputers.logic";

export const { readableComputers, computerRows } = createComputerLists(
  environmentSummaries,
  environmentSession.sessionStateAtom,
);
