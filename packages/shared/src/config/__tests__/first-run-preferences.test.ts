import { describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  createFirstRunContextKey,
  sanitizeFirstRunSuggestions,
  sanitizeFrontDeskExcludedProjects,
  sanitizeSetupEntry,
  sanitizeUserNoteEntries,
  shouldShowFirstRunSetupFromEntry,
  shallowMergeByContext,
  shallowMergeSetupEntry,
} from '../first-run.ts'
import {
  FIRST_INSIGHT_CARD_MAX_ENTRIES,
  FIRST_INSIGHT_CARD_MIN_ENTRIES,
  FIRST_INSIGHT_ITEMS_PER_SOURCE,
  FIRST_INSIGHT_MAX_RUNS_PER_SPACE,
  FIRST_INSIGHT_MAX_SUGGESTIONS,
  FIRST_INSIGHT_MAX_SYNTHESIS_CALLS,
  FIRST_INSIGHT_MAX_SYNTHESIS_INPUT_CHARS,
  FIRST_INSIGHT_MAX_TOTAL_MS,
  FIRST_INSIGHT_QUERIES_PER_SOURCE,
  FIRST_INSIGHT_SNIPPET_MAX_CHARS,
} from '../first-insight-limits.ts'
import { createProductSpaceContextKey, type AccountId, type ProductSpaceId } from '../../product-spaces/index.ts'

// POO-516 V2: the first-run preference keys are device-local state in
// preferences.json, and CONFIG_DIR is captured at module load — so the
// read/write round-trips run in a short-lived `bun --eval` subprocess with
// POLO_AI_CONFIG_DIR pointed at a throwaway config dir (same pattern as
// home-quick-access.test.ts); the real ~/.polo-ai is never touched.

const PREFERENCES_MODULE_PATH = pathToFileURL(
  join(import.meta.dir, '..', 'preferences.ts'),
).href

function runEval(configDir: string, code: string): string {
  const run = Bun.spawnSync([
    process.execPath,
    '--eval',
    `import {
      shouldShowFirstRunSetup,
      dismissFirstRunSetup,
      getUserNoteEntries,
      upsertUserNoteEntry,
      deleteUserNoteEntry,
      getDismissedInsightIds,
      dismissInsight,
      getSetupEntry,
      updateSetupEntry,
      getFirstRunSuggestions,
      setFirstRunSuggestions,
      dismissFirstRunSuggestion,
      getFrontDeskExcludedProjects,
      setFrontDeskExcludedProjects,
      updatePreferences,
      loadPreferences,
    } from '${PREFERENCES_MODULE_PATH}'; ${code}`,
  ], {
    env: { ...process.env, POLO_AI_CONFIG_DIR: configDir },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (run.exitCode !== 0) {
    throw new Error(run.stderr.toString())
  }
  return run.stdout.toString().trim()
}

const ACCOUNT = 'account-a' as AccountId
const PERSONAL = 'space-personal' as ProductSpaceId
const ENTERPRISE = 'space-enterprise' as ProductSpaceId
const PERSONAL_KEY = createProductSpaceContextKey(ACCOUNT, PERSONAL)
const ENTERPRISE_KEY = createProductSpaceContextKey(ACCOUNT, ENTERPRISE)

describe('first-run preference keys (POO-516 V2)', () => {
  it('round-trips note entries per space and keeps spaces isolated', () => {
    const configDir = mkdtempSync(join(tmpdir(), 'polo-first-run-notes-'))
    runEval(configDir, `
      upsertUserNoteEntry(${JSON.stringify(PERSONAL_KEY)}, { id: 'fp-1', text: '在做数据看板', source: 'insight', updatedAt: 10 });
      upsertUserNoteEntry(${JSON.stringify(ENTERPRISE_KEY)}, { id: 'fp-2', text: '对接 ERP', source: 'user', updatedAt: 20 });
    `)

    const personal = JSON.parse(runEval(
      configDir,
      `console.log(JSON.stringify(getUserNoteEntries(${JSON.stringify(PERSONAL_KEY)})))`,
    )) as Array<{ id: string }>
    const enterprise = JSON.parse(runEval(
      configDir,
      `console.log(JSON.stringify(getUserNoteEntries(${JSON.stringify(ENTERPRISE_KEY)})))`,
    )) as Array<{ id: string }>

    expect(personal.map(row => row.id)).toEqual(['fp-1'])
    expect(enterprise.map(row => row.id)).toEqual(['fp-2'])

    // Upsert by id replaces (no duplicate), delete removes (删掉不补).
    const afterUpsert = JSON.parse(runEval(configDir, `
      upsertUserNoteEntry(${JSON.stringify(PERSONAL_KEY)}, { id: 'fp-1', text: '在做数据看板第二版', source: 'user', updatedAt: 30 });
      console.log(JSON.stringify(getUserNoteEntries(${JSON.stringify(PERSONAL_KEY)})));
    `)) as Array<{ id: string; text: string; source: string }>
    expect(afterUpsert).toHaveLength(1)
    expect(afterUpsert[0]).toMatchObject({ id: 'fp-1', text: '在做数据看板第二版', source: 'user' })

    const afterDelete = JSON.parse(runEval(configDir, `
      deleteUserNoteEntry(${JSON.stringify(PERSONAL_KEY)}, 'fp-1');
      console.log(JSON.stringify(getUserNoteEntries(${JSON.stringify(PERSONAL_KEY)})));
    `)) as unknown[]
    expect(afterDelete).toEqual([])
  })

  it('shallow-merges: writing one key never disturbs the others or other context keys', () => {
    const configDir = mkdtempSync(join(tmpdir(), 'polo-first-run-merge-'))
    runEval(configDir, `
      upsertUserNoteEntry(${JSON.stringify(PERSONAL_KEY)}, { id: 'n1', text: '第一条', source: 'insight', updatedAt: 1 });
      updateSetupEntry(${JSON.stringify(PERSONAL_KEY)}, { dismissedAt: 111 });
      setFirstRunSuggestions(${JSON.stringify(PERSONAL_KEY)}, [{ id: 's1', text: '从周报开始' }]);
      setFrontDeskExcludedProjects(${JSON.stringify(PERSONAL_KEY)}, ['proj-1']);
      // A second space's notes coexist.
      upsertUserNoteEntry(${JSON.stringify(ENTERPRISE_KEY)}, { id: 'n2', text: '企业空间条目', source: 'user', updatedAt: 2 });
    `)

    // updatePreferences carrying ONLY notesByContext must keep setupEntry,
    // suggestions, excluded projects and the other space's notes intact.
    runEval(configDir, `
      updatePreferences({
        notesByContext: {
          ${JSON.stringify(PERSONAL_KEY)}: [{ id: 'n1', text: '第一条改', source: 'user', updatedAt: 3 }],
        },
      });
    `)

    const prefs = JSON.parse(
      readFileSync(join(configDir, 'preferences.json'), 'utf8'),
    ) as {
      notesByContext?: Record<string, Array<{ id: string; text: string; source: string; updatedAt: number }>>
      setupEntry?: Record<string, unknown>
      firstRunSuggestions?: Record<string, unknown[]>
      frontDeskExcludedProjects?: Record<string, string[]>
    }

    expect(prefs.notesByContext?.[PERSONAL_KEY]).toEqual([
      { id: 'n1', text: '第一条改', source: 'user', updatedAt: 3 },
    ])
    expect(prefs.notesByContext?.[ENTERPRISE_KEY]?.[0]?.id).toBe('n2')
    expect(prefs.setupEntry?.[PERSONAL_KEY]).toEqual({ dismissedAt: 111 })
    expect(prefs.firstRunSuggestions?.[PERSONAL_KEY]).toEqual([{ id: 's1', text: '从周报开始' }])
    expect(prefs.frontDeskExcludedProjects?.[PERSONAL_KEY]).toEqual(['proj-1'])
  })

  it('setupEntry shallow-merges per field — the SETUP-12 backfill keeps dismissedAt', () => {
    const configDir = mkdtempSync(join(tmpdir(), 'polo-first-run-setup-'))
    // A user who skipped first run, THEN connected (upgrade backfill):
    // connectedOnceAt lands without wiping dismissedAt.
    runEval(configDir, `
      dismissFirstRunSetup(${JSON.stringify(PERSONAL_KEY)});
      updateSetupEntry(${JSON.stringify(PERSONAL_KEY)}, { connectedOnceAt: 999 });
    `)
    const entry = JSON.parse(runEval(
      configDir,
      `console.log(JSON.stringify(getSetupEntry(${JSON.stringify(PERSONAL_KEY)})))`,
    )) as { dismissedAt?: number; connectedOnceAt?: number }
    expect(entry.dismissedAt).toBeGreaterThan(0)
    expect(entry.connectedOnceAt).toBe(999)
    // Both markers set → the window never shows again (SETUP-05/06/12).
    expect(JSON.parse(runEval(
      configDir,
      `console.log(JSON.stringify(shouldShowFirstRunSetup(${JSON.stringify(PERSONAL_KEY)})))`,
    ))).toBe(false)
  })

  it('shouldShowFirstRunSetup: fresh space true; dismissed or connected once false', () => {
    const configDir = mkdtempSync(join(tmpdir(), 'polo-first-run-show-'))
    // Fresh space → show.
    expect(JSON.parse(runEval(
      configDir,
      `console.log(JSON.stringify(shouldShowFirstRunSetup(${JSON.stringify(PERSONAL_KEY)})))`,
    ))).toBe(true)
    // Connected once (no dismiss) → SETUP-06 never again.
    runEval(configDir, `updateSetupEntry(${JSON.stringify(ENTERPRISE_KEY)}, { connectedOnceAt: 1 });`)
    expect(JSON.parse(runEval(
      configDir,
      `console.log(JSON.stringify(shouldShowFirstRunSetup(${JSON.stringify(ENTERPRISE_KEY)})))`,
    ))).toBe(false)
  })

  it('insight dismissal, suggestions dismissal and excluded projects round-trip', () => {
    const configDir = mkdtempSync(join(tmpdir(), 'polo-first-run-rest-'))
    expect(JSON.parse(runEval(configDir, `
      dismissInsight(${JSON.stringify(PERSONAL_KEY)}, ['fp-deleted-1']);
      setFirstRunSuggestions(${JSON.stringify(PERSONAL_KEY)}, [
        { id: 's1', text: '一' }, { id: 's2', text: '二' }, { id: 's3', text: '三' },
      ]);
      dismissFirstRunSuggestion(${JSON.stringify(PERSONAL_KEY)}, 's2');
      console.log(JSON.stringify([
        getDismissedInsightIds(${JSON.stringify(PERSONAL_KEY)}).length > 0,
        getDismissedInsightIds(${JSON.stringify(ENTERPRISE_KEY)}).length > 0,
        getFirstRunSuggestions(${JSON.stringify(PERSONAL_KEY)}).map(row => row.id),
      ]));
    `))).toEqual([true, false, ['s1', 's3']])

    runEval(configDir, `setFrontDeskExcludedProjects(${JSON.stringify(PERSONAL_KEY)}, ['p1', 'p2']);`)
    expect(JSON.parse(runEval(
      configDir,
      `console.log(JSON.stringify(getFrontDeskExcludedProjects(${JSON.stringify(PERSONAL_KEY)})))`,
    ))).toEqual(['p1', 'p2'])
  })

  it('legacy preferences files without the new keys read unchanged', () => {
    const configDir = mkdtempSync(join(tmpdir(), 'polo-first-run-legacy-'))
    const { writeFileSync } = require('node:fs') as typeof import('node:fs')
    writeFileSync(
      join(configDir, 'preferences.json'),
      JSON.stringify({ name: '王工', timezone: 'Asia/Shanghai' }),
      'utf-8',
    )
    expect(JSON.parse(runEval(
      configDir,
      `console.log(JSON.stringify([
        shouldShowFirstRunSetup(${JSON.stringify(PERSONAL_KEY)}),
        getUserNoteEntries(${JSON.stringify(PERSONAL_KEY)}).length,
        getFirstRunSuggestions(${JSON.stringify(PERSONAL_KEY)}).length,
        getFrontDeskExcludedProjects(${JSON.stringify(PERSONAL_KEY)}).length,
      ]))`,
    ))).toEqual([true, 0, 0, 0])
  })
})

describe('first-run sanitizers (pure)', () => {
  it('drops malformed notes, dedupes ids and caps the list', () => {
    const entries = sanitizeUserNoteEntries([
      { id: 'a', text: 'ok', source: 'insight', updatedAt: 1 },
      { id: 'a', text: 'dup', source: 'insight', updatedAt: 2 },
      { id: '', text: 'no id', source: 'user', updatedAt: 3 },
      { id: 'b', text: '   ', source: 'user', updatedAt: 4 },
      { id: 'c', text: 'bad source', source: 'robot', updatedAt: 5 },
      { id: 'd', text: 'no time', source: 'user', updatedAt: Number.NaN },
      'not-an-object',
    ])
    expect(entries.map(row => row.id)).toEqual(['a'])
  })

  it('caps suggestions at 3 and excluded projects sanitize to plain strings', () => {
    expect(sanitizeFirstRunSuggestions([
      { id: '1', text: '一' }, { id: '2', text: '二' },
      { id: '3', text: '三' }, { id: '4', text: '四' },
    ]).map(row => row.id)).toEqual(['1', '2', '3'])
    expect(sanitizeFrontDeskExcludedProjects(['p1', '', 'p1', 42, 'p2'])).toEqual(['p1', 'p2'])
    expect(sanitizeSetupEntry({ connectedOnceAt: 5, dismissedAt: 'x' })).toEqual({ connectedOnceAt: 5 })
    expect(sanitizeSetupEntry(null)).toEqual({})
  })

  it('shallow merge helpers keep untouched keys/fields', () => {
    expect(shallowMergeByContext({ a: [1], b: [2] }, { b: [3] })).toEqual({ a: [1], b: [3] })
    expect(shallowMergeByContext(undefined, { a: [] })).toEqual({ a: [] })
    expect(shallowMergeSetupEntry({ dismissedAt: 1 }, { connectedOnceAt: 2 })).toEqual({ dismissedAt: 1, connectedOnceAt: 2 })
    expect(shouldShowFirstRunSetupFromEntry({ dismissedAt: 1 })).toBe(false)
    expect(shouldShowFirstRunSetupFromEntry({ connectedOnceAt: 1 })).toBe(false)
    expect(shouldShowFirstRunSetupFromEntry({})).toBe(true)
    expect(shouldShowFirstRunSetupFromEntry(undefined)).toBe(true)
  })

  it('the first-run context key equals the product-space context key', () => {
    expect(createFirstRunContextKey(ACCOUNT, PERSONAL)).toBe(createProductSpaceContextKey(ACCOUNT, PERSONAL))
  })
})

describe('first-insight-limits constants (POO-516 V2)', () => {
  it('pins the plan budgets', () => {
    expect(FIRST_INSIGHT_QUERIES_PER_SOURCE).toBe(3)
    expect(FIRST_INSIGHT_ITEMS_PER_SOURCE).toBe(8)
    expect(FIRST_INSIGHT_SNIPPET_MAX_CHARS).toBe(300)
    expect(FIRST_INSIGHT_MAX_SYNTHESIS_CALLS).toBe(4)
    expect(FIRST_INSIGHT_MAX_SYNTHESIS_INPUT_CHARS).toBe(12000)
    expect(FIRST_INSIGHT_MAX_TOTAL_MS).toBe(120_000)
    expect(FIRST_INSIGHT_CARD_MIN_ENTRIES).toBe(3)
    expect(FIRST_INSIGHT_CARD_MAX_ENTRIES).toBe(5)
    expect(FIRST_INSIGHT_MAX_SUGGESTIONS).toBe(3)
    expect(FIRST_INSIGHT_MAX_RUNS_PER_SPACE).toBe(2)
  })
})
