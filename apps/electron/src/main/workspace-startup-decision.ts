/**
 * POO-579 U2 (review 10) — the createInitialWindows recovery branch, extracted
 * as a pure decision so the startup wiring stays testable without Electron.
 *
 * Input: how many workspaces the config now holds (AFTER the bootstrap's
 * self-healing initialization) and that initialization's outcome
 * (`instance.configInit`). Output: whether the default workspace is skipped
 * and whether the「工作区已重置」notice must be parked for the renderer to
 * pull via `workspaces:recoveryTake`.
 *
 * Rules (review 7):
 * - The default workspace is skipped whenever entries exist — restored
 *   identities land here regardless of whether an init action happened.
 * - `initialized` gates only the TELLING: a brand-new identity created
 *   DESPITE prior data traces on disk notifies (WSID-05/11); a genuine first
 *   install (no traces) and an existing-but-empty config (user deleted all
 *   workspaces) stay silent.
 */

import type { StoredConfigInitOutcome } from '@polo-ai/shared/config'
import type { WorkspacesRecoveryNotice } from '@polo-ai/shared/protocol'

export type WorkspaceStartupAction =
  | { kind: 'use-recovered' }
  | { kind: 'create-default'; notice: WorkspacesRecoveryNotice | null }

export function decideWorkspaceStartupAction(
  workspacesCount: number,
  configInit: StoredConfigInitOutcome,
): WorkspaceStartupAction {
  if (workspacesCount > 0) return { kind: 'use-recovered' }
  const notice: WorkspacesRecoveryNotice | null =
    configInit.initialized && configInit.source === 'created' && configInit.hadPriorData
      ? { source: 'created' }
      : null
  return { kind: 'create-default', notice }
}
