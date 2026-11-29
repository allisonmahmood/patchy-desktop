// Patchy prototype: who may call each Patchy RPC, and the label its traces carry. The base's scope
// and aggregate tables spread these (RpcAuthorization.ts, RpcInstrumentation.ts), so a new Patchy
// call needs a line here and none there.
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  PATCHY_WS_METHODS,
  type PatchyWsMethod,
} from "@patchy-desktop/contracts";

const M = PATCHY_WS_METHODS;
const read = AuthOrchestrationReadScope;
const operate = AuthOrchestrationOperateScope;

export const PATCHY_RPC_SCOPES = {
  [M.patchyStatus]: read,
  [M.patchyListPatches]: read,
  [M.listAssistants]: read,
  [M.getAssistant]: read,
  [M.readAssistantFile]: read,
  [M.listAssistantSkills]: read,
  [M.getAssistantReach]: read,
  [M.createAssistant]: operate,
  [M.updateAssistant]: operate,
  [M.archiveAssistant]: operate,
  [M.restoreAssistant]: operate,
  [M.deleteAssistant]: operate,
  [M.writeAssistantFile]: operate,
  [M.setAssistantReach]: operate,
} as const satisfies Record<PatchyWsMethod, typeof read | typeof operate>;

export const PATCHY_RPC_AGGREGATES = Object.fromEntries(
  Object.keys(PATCHY_RPC_SCOPES).map((method) => [method, "server"]),
) as Record<PatchyWsMethod, "server">;
