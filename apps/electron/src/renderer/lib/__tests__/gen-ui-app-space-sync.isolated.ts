/**
 * POO-539 (Q10-B/Q9-A) — the pure data layer that retires the「仅本机」
 * state. These tests pin the contracts the save bridges and the space-sync
 * bridge rely on:
 *
 * - the save idempotency sourceKey derivation (the home merge key AND the
 *   admin re-save key);
 * - the device-local canvas identity parse (launcher id + bundle file URL →
 *   {sessionId, appId, sourceKey}) the legacy migration plans from;
 * - the per-space pending-save queue (durable, sourceKey-deduped, bounded)
 *   that carries a save whose space leg failed until the space answers;
 * - the one-shot legacy migration plan (rekey when the space row already
 *   exists, enqueue when it does not, skip what cannot be derived);
 * - the shared create chain's contract (package → myAppsCreate with the
 *   sourceKey/icon; the A3b 200/201 verdict).
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/lib/__tests__/gen-ui-app-space-sync.isolated.ts`
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

const CONTEXT = 'v1:acc-1|space-1'
const CONTEXT_OTHER = 'v1:acc-1|space-2'

const {
  buildGenUiSourceKey,
  enqueuePendingGenUiSave,
  isGenUiAppIconSpec,
  loadGenUiLegacyMigrationDone,
  loadPendingGenUiSaves,
  markGenUiLegacyMigrationDone,
  markPendingGenUiSaveAttempt,
  parsePinnedCanvasAppIdentity,
  planLegacyLocalAppMigration,
  removePendingGenUiSave,
  __resetGenUiAppSpaceSyncForTests,
} = await import('../gen-ui-app-space-sync')

const { buildGenUiAppSrc } = await import('@polo-ai/ui/chat/GenUiAppCard')

type AppDefinition = import('../../../shared/tab-browser-types').AppDefinition
type PendingGenUiSpaceSave = import('../gen-ui-app-space-sync').PendingGenUiSpaceSave

function localCanvasApp(overrides: Partial<AppDefinition> = {}): AppDefinition {
  return {
    id: 'gen-ui-app-app-7',
    name: '报销计算器',
    url: buildGenUiAppSrc('/home/u/.polo-ai/sessions/sess-42/data/genui-apps/app-7/index.html', ''),
    type: 'webapp',
    createdAt: 1,
    order: 0,
    ...overrides,
  }
}

afterEach(() => {
  window.localStorage.clear()
  __resetGenUiAppSpaceSyncForTests()
})

describe('buildGenUiSourceKey', () => {
  it('derives the stable genui:<sessionId>:<appId> key', () => {
    expect(buildGenUiSourceKey('sess-42', 'app-7')).toBe('genui:sess-42:app-7')
  })

  it('clamps to the admin wire cap (head preserved, tail chopped — the POO-205 A3b contract)', () => {
    const longSession = 's'.repeat(300)
    const key = buildGenUiSourceKey(longSession, 'app-7')
    expect(key.length).toBe(256)
    expect(key.startsWith('genui:')).toBe(true)
  })
})

describe('isGenUiAppIconSpec', () => {
  it('accepts a well-shaped {glyph, palette} and rejects the rest', () => {
    expect(isGenUiAppIconSpec({ glyph: 'Calculator', palette: 2 })).toBe(true)
    expect(isGenUiAppIconSpec({ glyph: '', palette: 2 })).toBe(false)
    expect(isGenUiAppIconSpec({ glyph: 'Calculator', palette: 1.5 })).toBe(false)
    expect(isGenUiAppIconSpec(null)).toBe(false)
    expect(isGenUiAppIconSpec('Calculator')).toBe(false)
  })
})

describe('parsePinnedCanvasAppIdentity', () => {
  it('parses the pinned bundle file URL into the canvas identity + sourceKey', () => {
    const identity = parsePinnedCanvasAppIdentity(localCanvasApp())
    expect(identity).toEqual({
      sessionId: 'sess-42',
      appId: 'app-7',
      sourceKey: 'genui:sess-42:app-7',
    })
  })

  it('decodes percent-encoded path segments (spaces, CJK session dirs)', () => {
    const app = localCanvasApp({
      url: buildGenUiAppSrc('/home/u/.polo-ai/projects/p 1/sessions/我的会话/data/genui-apps/app-7/index.html', ''),
    })
    expect(parsePinnedCanvasAppIdentity(app)).toEqual({
      sessionId: '我的会话',
      appId: 'app-7',
      sourceKey: 'genui:我的会话:app-7',
    })
  })

  it('rejects non-pinned ids, foreign URLs and id/path mismatches (fail closed)', () => {
    expect(parsePinnedCanvasAppIdentity(localCanvasApp({ id: 'web-1' }))).toBeNull()
    expect(parsePinnedCanvasAppIdentity(localCanvasApp({ id: 'gen-ui-app-' }))).toBeNull()
    expect(parsePinnedCanvasAppIdentity(localCanvasApp({ url: 'https://example.com/app' }))).toBeNull()
    expect(parsePinnedCanvasAppIdentity(localCanvasApp({ url: 'not a url' }))).toBeNull()
    expect(parsePinnedCanvasAppIdentity(localCanvasApp({
      url: buildGenUiAppSrc('/home/u/sessions/sess-42/data/genui-apps/OTHER-app/index.html', ''),
    }))).toBeNull()
    expect(parsePinnedCanvasAppIdentity(localCanvasApp({
      url: buildGenUiAppSrc('/home/u/sessions/sess-42/data/other/app-7/index.html', ''),
    }))).toBeNull()
  })
})

describe('the per-space pending-save queue', () => {
  const save = (over: Partial<PendingGenUiSpaceSave> = {}): Omit<PendingGenUiSpaceSave, 'attempts'> => ({
    sourceKey: 'genui:sess-42:app-7',
    sessionId: 'sess-42',
    appId: 'app-7',
    title: '报销计算器',
    enqueuedAt: 1000,
    ...over,
  })

  it('enqueues, dedupes by sourceKey, and survives a reload from localStorage', () => {
    enqueuePendingGenUiSave(CONTEXT, save())
    enqueuePendingGenUiSave(CONTEXT, save({ title: '重保存' }))
    enqueuePendingGenUiSave(CONTEXT, save({ sourceKey: 'genui:sess-9:app-2', sessionId: 'sess-9', appId: 'app-2', enqueuedAt: 2000 }))
    expect(loadPendingGenUiSaves(CONTEXT)).toHaveLength(2)
    expect(loadPendingGenUiSaves(CONTEXT)[0]!.title).toBe('重保存')
    // A second module read (fresh cache) re-reads the persisted store.
    __resetGenUiAppSpaceSyncForTests()
    expect(loadPendingGenUiSaves(CONTEXT)).toHaveLength(2)
  })

  it('scopes the queue per account+space context', () => {
    enqueuePendingGenUiSave(CONTEXT, save())
    expect(loadPendingGenUiSaves(CONTEXT_OTHER)).toEqual([])
    expect(loadPendingGenUiSaves(CONTEXT)).toHaveLength(1)
  })

  it('removes a landed save and records retry attempts', () => {
    enqueuePendingGenUiSave(CONTEXT, save())
    markPendingGenUiSaveAttempt(CONTEXT, 'genui:sess-42:app-7', 5000)
    expect(loadPendingGenUiSaves(CONTEXT)[0]).toMatchObject({ attempts: 1, lastAttemptAt: 5000 })
    removePendingGenUiSave(CONTEXT, 'genui:sess-42:app-7')
    expect(loadPendingGenUiSaves(CONTEXT)).toEqual([])
  })

  it('corrupted stores fail closed to an empty queue', () => {
    window.localStorage.setItem('poo539:genui-pending-saves:' + CONTEXT, '{not json')
    expect(loadPendingGenUiSaves(CONTEXT)).toEqual([])
    window.localStorage.setItem('poo539:genui-pending-saves:' + CONTEXT, '[{"sourceKey":"x"}]')
    expect(loadPendingGenUiSaves(CONTEXT)).toEqual([])
  })
})

describe('planLegacyLocalAppMigration — the one-shot 存量「仅本机」plan', () => {
  it('a row whose space twin already exists is REKEYED (no network write)', () => {
    const app = localCanvasApp()
    const plan = planLegacyLocalAppMigration(
      [app],
      [{ sourceKey: 'genui:sess-42:app-7' }],
    )
    expect(plan.rekey).toEqual([{ app, sourceKey: 'genui:sess-42:app-7' }])
    expect(plan.enqueue).toEqual([])
    expect(plan.skipped).toBe(0)
  })

  it('a row with no space twin is ENQUEUED into the pending-save queue', () => {
    const plan = planLegacyLocalAppMigration(
      [localCanvasApp()],
      [{ sourceKey: 'genui:sess-42:other' }],
      7777,
    )
    expect(plan.rekey).toEqual([])
    expect(plan.enqueue).toEqual([{
      sourceKey: 'genui:sess-42:app-7',
      sessionId: 'sess-42',
      appId: 'app-7',
      title: '报销计算器',
      enqueuedAt: 7777,
      attempts: 0,
    }])
    expect(plan.skipped).toBe(0)
  })

  it('the enqueued plan carries the row icon (Q13-A backfill of new saves only)', () => {
    const plan = planLegacyLocalAppMigration(
      [localCanvasApp({ icon: { glyph: 'Calculator', palette: 2 } })],
      [],
    )
    expect(plan.enqueue[0]!.icon).toEqual({ glyph: 'Calculator', palette: 2 })
  })

  it('new-format rows (already carrying a sourceKey) are left untouched', () => {
    const plan = planLegacyLocalAppMigration(
      [localCanvasApp({ sourceKey: 'genui:sess-42:app-7' })],
      [],
    )
    expect(plan.rekey).toEqual([])
    expect(plan.enqueue).toEqual([])
    expect(plan.skipped).toBe(0)
  })

  it('unparseable rows are SKIPPED, never guessed', () => {
    const plan = planLegacyLocalAppMigration(
      [localCanvasApp({ url: 'https://example.com/app' })],
      [],
    )
    expect(plan.rekey).toEqual([])
    expect(plan.enqueue).toEqual([])
    expect(plan.skipped).toBe(1)
  })

  it('the one-shot marker round-trips per context', () => {
    expect(loadGenUiLegacyMigrationDone(CONTEXT)).toBe(false)
    markGenUiLegacyMigrationDone(CONTEXT)
    expect(loadGenUiLegacyMigrationDone(CONTEXT)).toBe(true)
    expect(loadGenUiLegacyMigrationDone(CONTEXT_OTHER)).toBe(false)
  })
})

describe('createSpaceRowFromCanvasApp — the shared create chain', () => {
  it('packages in Main and creates with the scope + sourceKey + icon; 201 = new row', async () => {
    const calls: Array<Record<string, unknown>> = []
    const original = Object.getOwnPropertyDescriptor(window, 'electronAPI')
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        packageGenUiAppArtifact: async (request: Record<string, unknown>) => {
          calls.push({ leg: 'package', ...request })
          return { ok: true, bundleTempPath: '/tmp/x/bundle.zip' }
        },
        myAppsCreate: async (request: Record<string, unknown>) => {
          calls.push({ leg: 'create', ...request })
          return { status: 201 }
        },
      },
    })
    try {
      const { createSpaceRowFromCanvasApp } = await import('../gen-ui-app-space-sync')
      const result = await createSpaceRowFromCanvasApp(
        { accountId: 'acc-1', workspaceId: 'ws-1', productSpaceId: 'space-1' },
        { sessionId: 'sess-42', appId: 'app-7', title: '报销计算器', sourceKey: 'genui:sess-42:app-7', icon: { glyph: 'Calculator', palette: 2 } },
      )
      expect(result).toEqual({ savedAsNewVersion: false })
      expect(calls).toEqual([
        { leg: 'package', sessionId: 'sess-42', appId: 'app-7', title: '报销计算器' },
        {
          leg: 'create',
          accountId: 'acc-1',
          workspaceId: 'ws-1',
          productSpaceId: 'space-1',
          sourcePath: '/tmp/x/bundle.zip',
          name: '报销计算器',
          sourceKey: 'genui:sess-42:app-7',
          icon: { glyph: 'Calculator', palette: 2 },
        },
      ])
    } finally {
      if (original) Object.defineProperty(window, 'electronAPI', original)
      else delete (window as { electronAPI?: unknown }).electronAPI
    }
  })

  it('a failed packaging leg throws before any create (the bytes never move)', async () => {
    const original = Object.getOwnPropertyDescriptor(window, 'electronAPI')
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        packageGenUiAppArtifact: async () => ({ ok: false, error: 'policy refused' }),
        myAppsCreate: async () => { throw new Error('must not be called') },
      },
    })
    try {
      const { createSpaceRowFromCanvasApp } = await import('../gen-ui-app-space-sync')
      await expect(createSpaceRowFromCanvasApp(
        { accountId: 'a', workspaceId: 'w', productSpaceId: 's' },
        { sessionId: 's1', appId: 'a1', title: 't', sourceKey: 'genui:s1:a1' },
      )).rejects.toThrow('policy refused')
    } finally {
      if (original) Object.defineProperty(window, 'electronAPI', original)
      else delete (window as { electronAPI?: unknown }).electronAPI
    }
  })
})
