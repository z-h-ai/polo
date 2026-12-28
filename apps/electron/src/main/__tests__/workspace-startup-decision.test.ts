/**
 * POO-579 U2 (review 10) — unit tests for the createInitialWindows recovery
 * branch decision (the main wiring consumes `instance.configInit` through
 * this pure function; see workspace-startup-decision.ts).
 *
 * Matrix:
 * - entries exist → default workspace skipped (review 7), no notice ever;
 * - created + prior data traces → create default AND park the notice (the
 *   real incident shape: WSID-05/11);
 * - created without traces (genuine first install) → silent;
 * - recovered sources (backup / anchors / unique) → silent;
 * - no init action happened (existing config, e.g. user emptied it) → silent.
 */
import { describe, expect, it } from 'bun:test'
import { decideWorkspaceStartupAction } from '../workspace-startup-decision'
import type { StoredConfigInitOutcome } from '@polo-ai/shared/config'

function outcome(overrides: Partial<StoredConfigInitOutcome>): StoredConfigInitOutcome {
  return { initialized: true, source: 'created', hadPriorData: false, ...overrides }
}

describe('workspace startup decision (POO-579 review 10)', () => {
  it('skips the default workspace whenever entries exist — restored identities win (review 7)', () => {
    for (const source of ['recovered_backup', 'claimed_anchors', 'claimed_unique', 'created'] as const) {
      const action = decideWorkspaceStartupAction(2, outcome({ initialized: false, source }))
      expect(action).toEqual({ kind: 'use-recovered' })
    }
    // Even a `created` outcome with traces skips the default when the
    // self-heal restored entries after the workspaces were counted.
    expect(decideWorkspaceStartupAction(1, outcome({ source: 'created', hadPriorData: true }))).toEqual({ kind: 'use-recovered' })
  })

  it('notifies when a fresh identity was created despite prior data on disk (WSID-05/11)', () => {
    const action = decideWorkspaceStartupAction(0, outcome({ initialized: true, source: 'created', hadPriorData: true }))
    expect(action).toEqual({ kind: 'create-default', notice: { source: 'created' } })
  })

  it('stays silent on a genuine first install (no prior traces)', () => {
    const action = decideWorkspaceStartupAction(0, outcome({ initialized: true, source: 'created', hadPriorData: false }))
    expect(action).toEqual({ kind: 'create-default', notice: null })
  })

  it('stays silent when the config self-healed into a real identity (recovered sources)', () => {
    for (const source of ['recovered_backup', 'claimed_anchors', 'claimed_unique'] as const) {
      const action = decideWorkspaceStartupAction(0, outcome({ source, hadPriorData: true }))
      expect(action).toEqual({ kind: 'create-default', notice: null })
    }
  })

  it('stays silent when no init action happened (existing-but-empty config)', () => {
    const action = decideWorkspaceStartupAction(0, outcome({ initialized: false, source: 'created', hadPriorData: true }))
    expect(action).toEqual({ kind: 'create-default', notice: null })
  })
})
