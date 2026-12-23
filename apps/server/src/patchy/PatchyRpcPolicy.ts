// Patchy prototype: who may call each Patchy RPC, and the label its traces carry. The base's scope
// and aggregate tables spread these (RpcAuthorization.ts, RpcInstrumentation.ts), so a new Patchy
// call needs a line here and none there.
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
} from "@patchy-desktop/contracts/auth";
import { PATCHY_WS_METHODS, type PatchyWsMethod } from "@patchy-desktop/contracts/patchy";

const M = PATCHY_WS_METHODS;
const read = AuthOrchestrationReadScope;
const operate = AuthOrchestrationOperateScope;
// An assistant's files are read and written under the scopes the base asks for a project's files.
const readFiles = AuthFilesystemReadScope;
const writeFiles = AuthFilesystemWriteScope;
// A credential for the app's own window goes only to a client that may say where credentials go.
const credentials = AuthProvidersManageScope;

export const PATCHY_RPC_SCOPES = {
  [M.listConnectionTools]: credentials,
  [M.setConnectionTool]: credentials,
  [M.answerConnectionAccess]: credentials,
  [M.listConnectionGrants]: credentials,
  [M.removeConnectionGrant]: credentials,
  [M.renewConnectionGrant]: credentials,
  [M.patchySubscribeStatus]: read,
  [M.patchyListPatches]: read,
  [M.patchySignIn]: operate,
  [M.patchyCancelSignIn]: operate,
  [M.patchyTakeWindowSignIn]: credentials,
  [M.patchySignOut]: operate,
  [M.patchyWindowLoggedOut]: operate,
  [M.patchySetUpBuilding]: operate,
  [M.patchyCancelBuildingSetup]: operate,
  [M.patchyRecheckBuilding]: operate,
  [M.listAssistants]: read,
  [M.getAssistant]: read,
  [M.readAssistantPicture]: read,
  [M.readAssistantFile]: readFiles,
  [M.listAssistantSkills]: readFiles,
  [M.getAssistantReach]: read,
  [M.createAssistant]: operate,
  [M.updateAssistant]: operate,
  [M.archiveAssistant]: operate,
  [M.restoreAssistant]: operate,
  [M.deleteAssistant]: operate,
  [M.writeAssistantFile]: writeFiles,
  [M.setAssistantReach]: operate,
  [M.startAssistantFresh]: operate,
  [M.cancelAssistantFreshStart]: operate,
  [M.listAssistantResets]: read,
  [M.listAssistantSchedules]: read,
  [M.listAssistantRuns]: read,
  [M.listAssistantCards]: read,
  [M.getAssistantCardReplyContext]: read,
  [M.listRunThreads]: read,
  [M.getAssistantRunSteps]: read,
  [M.patchySubscribeActivity]: read,
  [M.createAssistantSchedule]: operate,
  [M.updateAssistantSchedule]: operate,
  [M.pauseAssistantSchedule]: operate,
  [M.resumeAssistantSchedule]: operate,
  [M.deleteAssistantSchedule]: operate,
  [M.runAssistantScheduleNow]: operate,
  [M.cancelAssistantRun]: operate,
  [M.acknowledgeAssistantCard]: operate,
  [M.listAssistantProposals]: read,
  [M.answerAssistantProposal]: operate,
} as const satisfies Record<
  PatchyWsMethod,
  typeof read | typeof operate | typeof readFiles | typeof writeFiles | typeof credentials
>;

export const PATCHY_RPC_AGGREGATES = Object.fromEntries(
  Object.keys(PATCHY_RPC_SCOPES).map((method) => [method, "server"]),
) as Record<PatchyWsMethod, "server">;
