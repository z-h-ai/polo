/**
 * POO-351 — context stable prefix tests.
 *
 * Covers three things:
 *  1. With `datePrecision: 'day'` + `formatSourceState(true)`, the FULLY
 *     assembled system prompt (getSystemPrompt + buildContextParts +
 *     formatSourceState, with several sources) is byte-for-byte identical
 *     across two times minutes apart on the same day — the property that lets
 *     the provider prompt cache keep hitting at user-turn starts.
 *  2. The default path (no new arguments) keeps the pre-POO-351 behavior byte
 *     for byte: `getDateTimeContext()` minute-level format, and
 *     `formatSourceState()` rounds 1 & 2 golden outputs (round 2 losing the
 *     introduction list is the existing behavior, preserved as-is).
 *  3. The two config switches: `contextStablePrefix` is boolean and defaults
 *     to true; `contextOnDemand` is the POO-354 tri-state
 *     (`true | false | 'auto'`) defaulting to 'auto'. User-config overrides
 *     win over bundled config-defaults.json, corrupt user values fail closed
 *     to false (never falling through to the bundled 'auto'), and the
 *     deprecated boolean view `getContextOnDemandEnabled()` reads false for
 *     'auto' — read in a subprocess against a temp POLO_AI_CONFIG_DIR, never
 *     the real ~/.polo-ai.
 */
import { describe, it, expect, mock, beforeEach, afterAll, setSystemTime } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { pathToFileURL } from 'url'

// Deterministic module gates, same pattern as system-generative-ui.test.ts —
// the assembled prompt must not depend on the developer's on-disk toggles.
mock.module('../../config/generative-ui.ts', () => ({
  GenerativeUiCapabilitySchema: {
    safeParse: (value: unknown) => ({ success: true as const, data: value }),
    parse: (value: unknown) => value,
  },
  setGenerativeUiRemoteCapability: () => {},
  isGenerativeUiRemoteInlineDisabled: () => false,
  isGenerativeUiRemoteCanvasDisabled: () => false,
  isGenerativeUiInlineEnabled: () => false,
  isGenerativeUiCanvasEnabled: () => false,
}))

mock.module('../../config/preferences.ts', () => ({
  getCoAuthorPreference: () => true,
  formatPreferencesForPrompt: () => '',
}))

import { getDateTimeContext, getSystemPrompt } from '../system.ts'
import { parseContextOnDemandSetting } from '../../config/storage.ts'
import { PromptBuilder } from '../../agent/core/prompt-builder.ts'
import { SourceManager } from '../../agent/core/source-manager.ts'
import type { PromptBuilderConfig } from '../../agent/core/types.ts'
import type { LoadedSource } from '../../sources/types.ts'

// Same-day times minutes apart; NEXT_DAY crosses the calendar-day boundary.
const T1 = new Date('2026-12-13T10:00:00')
const T2 = new Date('2026-12-13T10:07:00')
const NEXT_DAY = new Date('2026-12-14T10:07:00')

afterAll(() => {
  // Restore real time so a shared-process `bun test` run is not left mocked.
  try {
    setSystemTime()
  } catch {
    // older bun: reset unsupported — process isolation still bounds the leak
  }
  // Remove every temp POLO_AI_CONFIG_DIR the switch fixtures created.
  for (const dir of switchFixtureConfigDirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // best-effort cleanup; never fail the suite on a leftover tmpdir
    }
  }
})

// ── Fixtures ───────────────────────────────────────────────────────────────

function createMockSource(
  slug: string,
  overrides: Partial<LoadedSource['config']> = {},
  withGuide = false
): LoadedSource {
  return {
    config: {
      id: `${slug}-id`,
      name: slug.charAt(0).toUpperCase() + slug.slice(1),
      slug,
      enabled: true,
      provider: 'test',
      type: 'mcp',
      tagline: `${slug} tagline`,
      ...overrides,
    },
    guide: withGuide ? { raw: '# guide' } : null,
    folderPath: `/test/sources/${slug}`,
    workspaceRootPath: '/test/workspace',
    workspaceId: 'test-workspace',
  }
}

/** Three sources: two active (one with a guide), one disabled. */
function makeSourceManager(): SourceManager {
  const manager = new SourceManager({})
  manager.setAllSources([
    createMockSource('github', { tagline: 'GitHub integration' }, true),
    createMockSource('slack', { tagline: 'Slack messaging' }),
    createMockSource('disabled-source', { enabled: false, tagline: 'Disabled' }),
  ])
  manager.updateActiveState(['github', 'slack'], [], ['github', 'slack'])
  return manager
}

const promptBuilder = new PromptBuilder({
  workspace: { rootPath: '/tmp/workspace' },
  session: { id: 'sess-stable-test' },
} as unknown as PromptBuilderConfig)

/**
 * Full assembly exactly as pi-agent.ts chatImpl does it:
 * [getSystemPrompt(...), ...buildContextParts(...)].filter(Boolean).join('\n\n')
 */
function assembleFullSystemPrompt(
  sourceManager: SourceManager,
  stable: boolean
): string {
  const baseSystemPrompt = getSystemPrompt(
    undefined,
    undefined,
    '/tmp/workspace',
    undefined,
    undefined,
    'Polo AI Backend',
    true
  )
  const sourceBlock = sourceManager.formatSourceState(stable)
  const contextParts = promptBuilder.buildContextParts(
    { plansFolderPath: '/tmp/workspace/plans', dataFolderPath: '/tmp/workspace/data' },
    sourceBlock,
    stable ? { datePrecision: 'day' } : undefined
  )
  return [baseSystemPrompt, ...contextParts].filter(Boolean).join('\n\n')
}

// ── 1. Stable full assembly across minutes ──────────────────────────────────

describe('stable prefix: full system prompt assembly (CTX-01)', () => {
  it('same day, minutes apart → byte-for-byte identical (with several sources)', () => {
    setSystemTime(T1)
    const managerA = makeSourceManager()
    const first = assembleFullSystemPrompt(managerA, true)

    setSystemTime(T2)
    // Round 2 runs on the SAME manager — the first call already marked every
    // source as seen, which is exactly the turn-2 situation in a live session.
    const second = assembleFullSystemPrompt(managerA, true)

    expect(second).toBe(first)
    // The stable assembly carries the full source introduction list.
    expect(first).toContain('- github: GitHub integration')
    expect(first).toContain('- slack: Slack messaging')
    expect(first).toContain('Guide: /test/sources/github/guide.md')
    expect(first).toContain('IMPORTANT: You MUST read a source\'s guide')
    // And the date-only line.
    expect(first).toContain("**USER'S DATE:")
    expect(first).not.toContain("**USER'S DATE AND TIME:")
  })

  it('next day → the date line changes (the test is actually time-sensitive)', () => {
    setSystemTime(T1)
    const sameDay = getDateTimeContext('day')
    setSystemTime(NEXT_DAY)
    const otherDay = getDateTimeContext('day')
    expect(otherDay).not.toBe(sameDay)
  })

  it('default path is NOT stable across minutes (sanity: the test detects drift)', () => {
    setSystemTime(T1)
    const managerA = makeSourceManager()
    const first = assembleFullSystemPrompt(managerA, false)
    setSystemTime(T2)
    const second = assembleFullSystemPrompt(makeSourceManager(), false)
    expect(second).not.toBe(first)
  })
})

// ── 2. Default path byte-for-byte baselines ────────────────────────────────

describe('default path: getDateTimeContext (minute precision, baseline)', () => {
  it('minute precision keeps the pre-POO-351 format exactly', () => {
    setSystemTime(T1)
    const line = getDateTimeContext()
    // Same formatting options as the pre-change implementation (weekday,
    // full date, hour, minute, short timezone — en-US, local timezone).
    const expectedDate = T1.toLocaleDateString('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      timeZoneName: 'short',
    })
    expect(line).toBe(
      `**USER'S DATE AND TIME: ${expectedDate}** - ALWAYS use this as the authoritative current date/time. Ignore any other date information.`
    )
    // The time of day is present (hour:minute) — this is what breaks caching.
    expect(line).toMatch(/\d{1,2}:\d{2}/)
    expect(line).not.toBe(getDateTimeContext('day'))
  })

  it('default is byte-identical to explicitly passing minute', () => {
    setSystemTime(T1)
    expect(getDateTimeContext()).toBe(getDateTimeContext('minute'))
  })
})

describe('day precision: date-only line', () => {
  it('drops hour/minute, keeps weekday/date/timezone, and uses the date-only wording', () => {
    setSystemTime(T1)
    const line = getDateTimeContext('day')
    const expectedDate = T1.toLocaleDateString('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      timeZoneName: 'short',
    })
    expect(line).toBe(
      `**USER'S DATE: ${expectedDate}** - ALWAYS use this as the authoritative current date. Ignore any other date information. If you need the current time of day, run \`date\` in the terminal.`
    )
    expect(line).not.toMatch(/\d{1,2}:\d{2}/)
    expect(line).not.toMatch(/\b(AM|PM)\b/)
    // Weekday survives (and the timezone is pinned by the exact-equality
    // check above — its rendering differs per machine, e.g. GMT+8 vs UTC).
    expect(line).toContain('Sunday, December 13, 2026')
  })

  it('two times minutes apart on the same day produce identical lines', () => {
    setSystemTime(T1)
    const first = getDateTimeContext('day')
    setSystemTime(T2)
    const second = getDateTimeContext('day')
    expect(second).toBe(first)
  })
})

// ── formatSourceState default-path goldens (pre-change behavior) ──────────

const GOLDEN_ROUND1 = [
  '<sources>',
  'Active: github, slack',
  'Inactive: disabled-source (disabled)',
  'Read each source\'s guide.md before first tool use — calls are blocked until guide is read.',
  '',
  '- github: GitHub integration',
  '  Guide: /test/sources/github/guide.md',
  '- slack: Slack messaging',
  '- disabled-source: Disabled',
  '',
  'IMPORTANT: You MUST read a source\'s guide with the Read tool BEFORE using any of its tools. Tool calls WILL BE REJECTED if the guide has not been read first.',
  '</sources>',
].join('\n')

// Round 2: every source is already "seen", so the introduction list (and the
// IMPORTANT notice inside it) disappears entirely. That IS the existing
// behavior this card deliberately preserves on the default path.
const GOLDEN_ROUND2 = [
  '<sources>',
  'Active: github, slack',
  'Inactive: disabled-source (disabled)',
  'Read each source\'s guide.md before first tool use — calls are blocked until guide is read.',
  '</sources>',
].join('\n')

describe('default path: formatSourceState (baseline, show-once)', () => {
  it('round 1 lists every source with taglines and guide paths', () => {
    const manager = makeSourceManager()
    expect(manager.formatSourceState()).toBe(GOLDEN_ROUND1)
  })

  it('round 2 loses the introduction list (existing behavior, preserved)', () => {
    const manager = makeSourceManager()
    manager.formatSourceState()
    expect(manager.formatSourceState()).toBe(GOLDEN_ROUND2)
    expect(GOLDEN_ROUND2).not.toBe(GOLDEN_ROUND1)
  })

  it('mid-conversation addition gets the "New:" header on the default path', () => {
    const manager = new SourceManager({})
    manager.setAllSources([createMockSource('github', { tagline: 'GitHub integration' }, true)])
    manager.updateActiveState(['github'], [], ['github'])
    manager.formatSourceState() // github is now known

    manager.setAllSources([
      createMockSource('github', { tagline: 'GitHub integration' }, true),
      createMockSource('linear', { tagline: 'Linear issues' }),
    ])
    manager.updateActiveState(['github', 'linear'], [], ['github', 'linear'])
    const block = manager.formatSourceState()
    expect(block).toContain('New:')
    expect(block).toContain('- linear: Linear issues')
    expect(block.indexOf('New:')).toBeLessThan(block.indexOf('- linear:'))
  })
})

// Stable mode renders the SAME content as default-path round 1, but the
// introduction list is sorted by slug (code-point order) so the block is
// byte-stable regardless of the order sources were loaded in.
const GOLDEN_STABLE = [
  '<sources>',
  'Active: github, slack',
  'Inactive: disabled-source (disabled)',
  'Read each source\'s guide.md before first tool use — calls are blocked until guide is read.',
  '',
  '- disabled-source: Disabled',
  '- github: GitHub integration',
  '  Guide: /test/sources/github/guide.md',
  '- slack: Slack messaging',
  '',
  'IMPORTANT: You MUST read a source\'s guide with the Read tool BEFORE using any of its tools. Tool calls WILL BE REJECTED if the guide has not been read first.',
  '</sources>',
].join('\n')

describe('stable mode: formatSourceState(true)', () => {
  it('round 2 keeps the full introduction list, byte-equal to round 1, without "New:"', () => {
    const manager = makeSourceManager()
    const first = manager.formatSourceState(true)
    const second = manager.formatSourceState(true)
    expect(second).toBe(first)
    expect(first).toBe(GOLDEN_STABLE) // slug-sorted introduction list
    expect(first).toContain('- disabled-source: Disabled')
    expect(first).toContain('IMPORTANT: You MUST read a source\'s guide')
    expect(first).not.toContain('New:')
  })

  it('a source added mid-conversation joins the list with no "New:" header', () => {
    const manager = new SourceManager({})
    manager.setAllSources([createMockSource('github', { tagline: 'GitHub integration' }, true)])
    manager.updateActiveState(['github'], [], ['github'])
    manager.formatSourceState(true) // round 1

    manager.setAllSources([
      createMockSource('github', { tagline: 'GitHub integration' }, true),
      createMockSource('linear', { tagline: 'Linear issues' }),
    ])
    manager.updateActiveState(['github', 'linear'], [], ['github', 'linear'])
    const block = manager.formatSourceState(true)
    expect(block).toContain('- github: GitHub integration')
    expect(block).toContain('- linear: Linear issues')
    expect(block).not.toContain('New:')
  })

  it('output is byte-identical regardless of setAllSources order (deterministic prefix)', () => {
    const buildSources = () => [
      createMockSource('github', { tagline: 'GitHub integration' }, true),
      createMockSource('slack', { tagline: 'Slack messaging' }),
      createMockSource('disabled-source', { enabled: false, tagline: 'Disabled' }),
    ]
    const forward = new SourceManager({})
    forward.setAllSources(buildSources())
    forward.updateActiveState(['github', 'slack'], [], ['github', 'slack'])

    const reversed = new SourceManager({})
    reversed.setAllSources([...buildSources()].reverse())
    reversed.updateActiveState(['github', 'slack'], [], ['github', 'slack'])

    expect(reversed.formatSourceState(true)).toBe(forward.formatSourceState(true))
    expect(forward.formatSourceState(true)).toBe(GOLDEN_STABLE)
  })

  it('stable mode lists the introduction in slug (code-point) order', () => {
    const manager = makeSourceManager()
    const block = manager.formatSourceState(true)
    expect(block.indexOf('- disabled-source: Disabled')).toBeLessThan(block.indexOf('- github:'))
    expect(block.indexOf('- github:')).toBeLessThan(block.indexOf('- slack:'))
  })

  it('default mode keeps the insertion order it was given', () => {
    const manager = new SourceManager({})
    manager.setAllSources([
      createMockSource('disabled-source', { enabled: false, tagline: 'Disabled' }),
      createMockSource('slack', { tagline: 'Slack messaging' }),
      createMockSource('github', { tagline: 'GitHub integration' }, true),
    ])
    manager.updateActiveState(['github', 'slack'], [], ['github', 'slack'])
    const block = manager.formatSourceState()
    expect(block.indexOf('- disabled-source: Disabled')).toBeLessThan(block.indexOf('- slack:'))
    expect(block.indexOf('- slack:')).toBeLessThan(block.indexOf('- github:'))
  })
})

// ── 3. Config switches ──────────────────────────────────────────────────────

const STORAGE_MODULE_PATH = pathToFileURL(
  join(import.meta.dir, '..', '..', 'config', 'storage.ts')
).href

interface SwitchFixture {
  configDir: string
  /** Values written into config-defaults.json `defaults` (absent keys omitted). */
  defaultsOverrides: Record<string, unknown>
  /** Values written into config.json (user config; absent keys omitted). */
  userOverrides: Record<string, unknown>
}

/** Every temp config dir created below — removed in afterAll. */
const switchFixtureConfigDirs: string[] = []

function setupSwitchFixture(options: Partial<SwitchFixture> = {}): SwitchFixture {
  const configDir = mkdtempSync(join(tmpdir(), 'polo-ai-config-switches-'))
  switchFixtureConfigDirs.push(configDir)
  const workspaceRoot = join(configDir, 'workspaces', 'my-workspace')
  mkdirSync(workspaceRoot, { recursive: true })

  writeFileSync(
    join(workspaceRoot, 'config.json'),
    JSON.stringify({
      id: 'ws-config-1',
      name: 'My Workspace',
      slug: 'my-workspace',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }, null, 2),
    'utf-8',
  )

  const userConfig: Record<string, unknown> = {
    workspaces: [{ id: 'ws-1', name: 'My Workspace', rootPath: workspaceRoot, createdAt: Date.now() }],
    activeWorkspaceId: 'ws-1',
    activeSessionId: null,
    llmConnections: [],
    ...options.userOverrides,
  }
  writeFileSync(join(configDir, 'config.json'), JSON.stringify(userConfig, null, 2), 'utf-8')

  const defaults: Record<string, unknown> = {
    version: 'test',
    description: 'test defaults',
    defaults: {
      notificationsEnabled: true,
      colorTheme: 'default',
      autoCapitalisation: true,
      sendMessageKey: 'enter',
      spellCheck: false,
      keepAwakeWhileRunning: false,
      richToolDescriptions: true,
      ...options.defaultsOverrides,
    },
    workspaceDefaults: {
      thinkingLevel: 'medium',
      permissionMode: 'ask',
      cyclablePermissionModes: ['safe', 'ask', 'allow-all'],
      localMcpServers: { enabled: true },
    },
  }
  writeFileSync(join(configDir, 'config-defaults.json'), JSON.stringify(defaults, null, 2), 'utf-8')

  return { configDir, defaultsOverrides: options.defaultsOverrides ?? {}, userOverrides: options.userOverrides ?? {} }
}

function runSwitchProbe(configDir: string): string {
  const run = Bun.spawnSync([
    process.execPath,
    '--eval',
    `import { getContextStablePrefixEnabled, getContextOnDemandEnabled, getContextOnDemandSetting } from '${STORAGE_MODULE_PATH}'; ` +
      `console.log(String(getContextStablePrefixEnabled()) + ',' + String(getContextOnDemandEnabled()) + ',' + String(getContextOnDemandSetting()))`,
  ], {
    env: { ...process.env, POLO_AI_CONFIG_DIR: configDir },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (run.exitCode !== 0) {
    throw new Error(`subprocess failed (exit ${run.exitCode})\nstderr:\n${run.stderr.toString()}`)
  }
  return run.stdout.toString().trim()
}

describe('parseContextOnDemandSetting (pure tri-state parser)', () => {
  it('passes through exactly true / false / "auto"', () => {
    expect(parseContextOnDemandSetting(true)).toBe(true)
    expect(parseContextOnDemandSetting(false)).toBe(false)
    expect(parseContextOnDemandSetting('auto')).toBe('auto')
  })

  it('rejects coerced/legacy/corrupt shapes with undefined', () => {
    expect(parseContextOnDemandSetting('true')).toBeUndefined()
    expect(parseContextOnDemandSetting('false')).toBeUndefined()
    expect(parseContextOnDemandSetting('AUTO')).toBeUndefined()
    expect(parseContextOnDemandSetting(1)).toBeUndefined()
    expect(parseContextOnDemandSetting(0)).toBeUndefined()
    expect(parseContextOnDemandSetting(null)).toBeUndefined()
    expect(parseContextOnDemandSetting({})).toBeUndefined()
    expect(parseContextOnDemandSetting(undefined)).toBeUndefined()
  })
})

// Probe output columns: getContextStablePrefixEnabled(),getContextOnDemandEnabled(),getContextOnDemandSetting()
describe('config switches: contextStablePrefix / contextOnDemand (POO-354 tri-state)', () => {
  beforeEach(() => {
    // Each fixture gets a fresh temp POLO_AI_CONFIG_DIR; the real ~/.polo-ai
    // is never touched.
  })

  it('all fail closed to false when neither user config nor defaults mention them', () => {
    const { configDir } = setupSwitchFixture()
    expect(runSwitchProbe(configDir)).toBe('false,false,false')
  })

  it('bundled defaults can enable contextStablePrefix without touching contextOnDemand', () => {
    const { configDir } = setupSwitchFixture({ defaultsOverrides: { contextStablePrefix: true } })
    expect(runSwitchProbe(configDir)).toBe('true,false,false')
  })

  it('bundled "auto" resolves the setting to "auto" while the boolean view fails closed to false', () => {
    const { configDir } = setupSwitchFixture({ defaultsOverrides: { contextOnDemand: 'auto' } })
    expect(runSwitchProbe(configDir)).toBe('false,false,auto')
  })

  it('bundled true enables both views (legacy defaults shape still works)', () => {
    const { configDir } = setupSwitchFixture({ defaultsOverrides: { contextOnDemand: true } })
    expect(runSwitchProbe(configDir)).toBe('false,true,true')
  })

  it('user config.json overrides a defaults-file true back to false', () => {
    const { configDir } = setupSwitchFixture({
      defaultsOverrides: { contextStablePrefix: true },
      userOverrides: { contextStablePrefix: false },
    })
    expect(runSwitchProbe(configDir)).toBe('false,false,false')
  })

  it('user config.json can enable a switch whose default is false', () => {
    const { configDir } = setupSwitchFixture({
      userOverrides: { contextStablePrefix: true },
    })
    expect(runSwitchProbe(configDir)).toBe('true,false,false')
  })

  it('the two switches are independent (both can be on together)', () => {
    const { configDir } = setupSwitchFixture({
      userOverrides: { contextStablePrefix: true, contextOnDemand: true },
    })
    expect(runSwitchProbe(configDir)).toBe('true,true,true')
  })

  it('user explicit false/true/"auto" each override the bundled "auto" default', () => {
    const base = { defaultsOverrides: { contextStablePrefix: true, contextOnDemand: 'auto' as const } }
    const userFalse = setupSwitchFixture({ ...base, userOverrides: { contextOnDemand: false } })
    expect(runSwitchProbe(userFalse.configDir)).toBe('true,false,false')
    const userTrue = setupSwitchFixture({ ...base, userOverrides: { contextOnDemand: true } })
    expect(runSwitchProbe(userTrue.configDir)).toBe('true,true,true')
    const userAuto = setupSwitchFixture({ ...base, userOverrides: { contextOnDemand: 'auto' } })
    expect(runSwitchProbe(userAuto.configDir)).toBe('true,false,auto')
  })

  it('corrupt user values fail closed to false and never fall through to the bundled "auto"', () => {
    for (const corrupt of ['AUTO', 'true', 1, null, {}]) {
      const { configDir } = setupSwitchFixture({
        defaultsOverrides: { contextOnDemand: 'auto' },
        userOverrides: { contextOnDemand: corrupt },
      })
      expect(runSwitchProbe(configDir)).toBe('false,false,false')
    }
  })

  it('a corrupt bundled default fails closed to false when user config omits the key', () => {
    // Step 3 of getContextOnDemandSetting: an unparseable config-defaults.json
    // value (hand-edited or stale bundled file) also fails closed — never
    // coerced ("AUTO" ≠ 'auto', 123 ≠ true).
    for (const corrupt of ['AUTO', 123]) {
      const { configDir } = setupSwitchFixture({
        defaultsOverrides: { contextOnDemand: corrupt },
      })
      expect(runSwitchProbe(configDir)).toBe('false,false,false')
    }
  })

  it('bundled apps/electron/resources/config-defaults.json keeps contextStablePrefix on and ships the "auto" tri-state default for v0.62.0', () => {
    const bundledPath = join(import.meta.dir, '..', '..', '..', '..', '..', 'apps', 'electron', 'resources', 'config-defaults.json')
    const bundled = JSON.parse(readFileSync(bundledPath, 'utf-8')) as { defaults: Record<string, unknown> }
    expect(bundled.defaults.contextStablePrefix).toBe(true)
    expect(bundled.defaults.contextOnDemand).toBe('auto')
  })
})

// Guard against accidental real-config writes from the fixtures above.
describe('fixture hygiene', () => {
  it('fixtures never wrote outside their temp config dir', () => {
    const { configDir } = setupSwitchFixture({ defaultsOverrides: { contextStablePrefix: true } })
    const written = JSON.parse(readFileSync(join(configDir, 'config-defaults.json'), 'utf-8'))
    expect(written.defaults.contextStablePrefix).toBe(true)
    expect(configDir.startsWith(tmpdir())).toBe(true)
  })
})
