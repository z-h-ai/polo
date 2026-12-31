import type { RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'

import { registerCliManagedHandlers } from '../../runtime/cli-managed-broker'
// POO-668 C1 (patch 09): the server-core capability-executor aggregator —
// C4 appends its two registration lines INSIDE the aggregator; this call
// site stays one line. (The extAccess RPC handlers are NOT registered here —
// they register iff the Electron assembly provides the external-access
// service, patch 21: a standalone server answers CHANNEL_NOT_FOUND.)
import { registerServerCoreCapabilityExecutors } from '../../external-access/executors/index'
import { registerAdminHandlers } from './admin'
import { registerAuthHandlers } from './auth'
import { registerAutomationsHandlers } from './automations'
import { registerProjectAutomationsHandlers } from './project-automations'
import { registerProjectContextHandlers } from './project-context'
import { registerProjectSkillsHandlers } from './project-skills'
import { registerProjectPromptsHandlers } from './project-prompts'
import { registerProjectMembersHandlers } from './project-members'
import { registerMyAppsHandlers } from './my-apps'
import { registerFilesHandlers } from './files'
import { registerFileEditHandlers } from './file-edit'
import { registerLabelsHandlers } from './labels'
import { registerLlmConnectionsHandlers } from './llm-connections'
import { registerMemberCircleHandlers } from './member-circles'
import { registerOAuthHandlers } from './oauth'
import { registerResourcesHandlers } from './resources'
import { registerOnboardingHandlers } from './onboarding'
import { registerSessionsHandlers } from './sessions'
import { registerProductSpaceHandlers } from './product-space'
export { registerSessionsHandlers, cleanupSessionFileWatchForClient } from './sessions'
export { clearClientActiveSession } from './client-active-session'
export { whenInitialSyncTrustedProductSpaceAccountRestored } from './admin'
import { registerServerHandlers } from './server'
import type { ServerHandlerContext } from '../../bootstrap/headless-start'
export type { ServerHandlerContext } from '../../bootstrap/headless-start'
export { getHealthCheck } from './server'
import { registerSettingsHandlers } from './settings'
import { registerSkillsHandlers } from './skills'
import { registerSourcesHandlers } from './sources'
import { registerStatusesHandlers } from './statuses'
import { registerSystemCoreHandlers } from './system'
import { registerTransferHandlers } from './transfer'
import { registerWorkspaceCoreHandlers } from './workspace'
import { registerMessagingHandlers } from './messaging'

export function registerCoreRpcHandlers(
  server: RpcServer,
  deps: HandlerDeps,
  serverCtx?: ServerHandlerContext,
): void {
  const adminSessions = registerAdminHandlers(server, deps)
  if (deps.desktopManagedCli) registerCliManagedHandlers(server)
  registerAuthHandlers(server, deps, adminSessions)
  registerAutomationsHandlers(server, deps)
  registerProjectAutomationsHandlers(server, deps)
  registerFilesHandlers(server, deps)
  registerFileEditHandlers(server, deps)
  registerLabelsHandlers(server, deps)
  registerLlmConnectionsHandlers(server, deps)
  registerProjectContextHandlers(server, deps)
  registerProjectSkillsHandlers(server, deps)
  registerProjectPromptsHandlers(server, deps)
  registerProjectMembersHandlers(server)
  registerServerCoreCapabilityExecutors(deps, server)
  registerMyAppsHandlers(server, deps)
  registerMemberCircleHandlers(server, deps)
  registerOAuthHandlers(server, deps)
  registerOnboardingHandlers(server, deps)
  registerResourcesHandlers(server, deps)
  registerSessionsHandlers(server, deps)
  registerProductSpaceHandlers(server, deps)
  if (serverCtx) registerServerHandlers(server, deps, serverCtx)
  registerSettingsHandlers(server, deps)
  registerSkillsHandlers(server, deps)
  registerSourcesHandlers(server, deps)
  registerStatusesHandlers(server, deps)
  registerSystemCoreHandlers(server, deps)
  registerTransferHandlers(server)
  registerWorkspaceCoreHandlers(server, deps)
  registerMessagingHandlers(server, deps)
}

export { registerCliExecutionHandlers } from './cli-execution'
