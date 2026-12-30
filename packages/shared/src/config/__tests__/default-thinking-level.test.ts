import { describe, expect, it } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { pathToFileURL } from 'url'
import { THINKING_LEVEL_IDS } from '../../agent/thinking-levels.ts'

const STORAGE_MODULE_PATH = pathToFileURL(join(import.meta.dir, '..', 'storage.ts')).href
const FLAGS_MODULE_PATH = pathToFileURL(join(import.meta.dir, '..', '..', 'turn-runtime-flags.ts')).href

function setupWorkspaceConfigDir(options: { omitWorkspaceThinkingLevel?: boolean } = {}) {
  const configDir = mkdtempSync(join(tmpdir(), 'polo-ai-config-thinking-'))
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

  const configPath = join(configDir, 'config.json')
  writeFileSync(
    configPath,
    JSON.stringify({
      workspaces: [{ id: 'ws-1', name: 'My Workspace', rootPath: workspaceRoot, createdAt: Date.now() }],
      activeWorkspaceId: 'ws-1',
      activeSessionId: null,
      llmConnections: [],
    }, null, 2),
    'utf-8',
  )

  writeFileSync(
    join(configDir, 'config-defaults.json'),
    JSON.stringify({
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
      },
      workspaceDefaults: {
        // POO-435: omitting the key exercises the built-in 'max' final
        // fallback (no fixture default, no app-level default).
        ...(options.omitWorkspaceThinkingLevel ? {} : { thinkingLevel: 'off' }),
        // POO-363 规则 01: fixture mirrors the bundled config-defaults.json
        // (default allow-all, two-mode cycle).
        permissionMode: 'allow-all',
        cyclablePermissionModes: ['safe', 'allow-all'],
        localMcpServers: { enabled: true },
      },
    }, null, 2),
    'utf-8',
  )

  return { configDir, configPath }
}

function runEval(configDir: string, code: string): string {
  const run = Bun.spawnSync([
    process.execPath,
    '--eval',
    `import { getDefaultThinkingLevel, setDefaultThinkingLevel, getAdminThinkingPolicy, setAdminThinkingPolicy, getAdminCompactionAutomation, setAdminCompactionAutomation, isCompactionAutomationActive } from '${STORAGE_MODULE_PATH}'; import { TURN_RUNTIME_FLAGS } from '${FLAGS_MODULE_PATH}'; ${code}`,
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

describe('default thinking level storage', () => {
  it('falls back to bundled default when no app-level default is set', () => {
    const { configDir } = setupWorkspaceConfigDir()
    const output = runEval(configDir, "console.log(String(getDefaultThinkingLevel()))")
    expect(output).toBe('off')
  })

  it('falls back to the built-in max default when the fixture has no workspace thinking level (POO-435)', () => {
    const { configDir } = setupWorkspaceConfigDir({ omitWorkspaceThinkingLevel: true })
    const output = runEval(configDir, "console.log(String(getDefaultThinkingLevel()))")
    expect(output).toBe('max')
  })

  it('persists defaultThinkingLevel to config.json', () => {
    const { configDir, configPath } = setupWorkspaceConfigDir()

    runEval(configDir, "setDefaultThinkingLevel('max'); console.log(String(getDefaultThinkingLevel()))")

    const config = JSON.parse(readFileSync(configPath, 'utf-8'))
    expect(config.defaultThinkingLevel).toBe('max')
  })

  it('round-trips persisted value across processes', () => {
    const { configDir } = setupWorkspaceConfigDir()
    runEval(configDir, "setDefaultThinkingLevel('medium')")
    const output = runEval(configDir, "console.log(String(getDefaultThinkingLevel()))")
    expect(output).toBe('medium')
  })

  // POO-595 (2026-12-30): per-test budget raised from bun's 5s default to 30s.
  // This case spawns ~2 bun subprocesses per thinking level serially (~1.3s each
  // under contention); the 5s default was never an assertion, and with Docker
  // resident on the gate machine it overran deterministically (dev tree 3/3
  // fail, same signature as the POO-518 wait-budget family).
  it('supports every thinking level', () => {
    const { configDir } = setupWorkspaceConfigDir()
    for (const level of THINKING_LEVEL_IDS) {
      runEval(configDir, `setDefaultThinkingLevel('${level}')`)
      const output = runEval(configDir, "console.log(String(getDefaultThinkingLevel()))")
      expect(output).toBe(level)
    }
  }, 30_000)

  it('migrates legacy "think" value to "medium"', () => {
    const { configDir, configPath } = setupWorkspaceConfigDir()
    // Manually write the legacy 'think' value to config
    const config = JSON.parse(readFileSync(configPath, 'utf-8'))
    config.defaultThinkingLevel = 'think'
    writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf-8')

    const output = runEval(configDir, "console.log(String(getDefaultThinkingLevel()))")
    expect(output).toBe('medium')
  })
})

describe('admin thinking policy storage (POO-435)', () => {
  it('returns undefined when no policy was synced', () => {
    const { configDir } = setupWorkspaceConfigDir()
    const output = runEval(configDir, "console.log(String(getAdminThinkingPolicy() === undefined))")
    expect(output).toBe('true')
  })

  it('round-trips a synced policy and clears on undefined', () => {
    const { configDir, configPath } = setupWorkspaceConfigDir()
    const output = runEval(configDir, [
      "setAdminThinkingPolicy({ version: 1, defaultLevel: 'high', models: { 'deepseek-flash': 'xhigh' }, callerOverride: 'allowed', callerAllowedLevels: ['low', 'max'] })",
      "const a = JSON.stringify(getAdminThinkingPolicy())",
      "setAdminThinkingPolicy(undefined)",
      "const b = String(getAdminThinkingPolicy() === undefined)",
      "console.log(a + '|' + b)",
    ].join('; '))
    expect(output).toBe(
      '{"version":1,"defaultLevel":"high","models":{"deepseek-flash":"xhigh"},"callerOverride":"allowed","callerAllowedLevels":["low","max"]}|true',
    )
    // The cleared value must not linger in the stored config file.
    const config = JSON.parse(readFileSync(configPath, 'utf-8'))
    expect(config.adminThinkingPolicy).toBeUndefined()
  })
})

describe('admin compaction automation storage (POO-568)', () => {
  it('reads as off when nothing was synced (fail closed, 运营不配即关)', () => {
    const { configDir } = setupWorkspaceConfigDir()
    const output = runEval(configDir, "console.log(String(getAdminCompactionAutomation()) + '|' + String(isCompactionAutomationActive()))")
    expect(output).toBe('false|false')
  })

  it('round-trips the literal true and clears on false; the engineering flag gates the effective switch', () => {
    const { configDir, configPath } = setupWorkspaceConfigDir()
    const output = runEval(configDir, [
      'setAdminCompactionAutomation(true)',
      "const a = String(getAdminCompactionAutomation()) + ',' + String(isCompactionAutomationActive())",
      'TURN_RUNTIME_FLAGS.compactionAutomation = false',
      'const b = String(isCompactionAutomationActive())',
      'TURN_RUNTIME_FLAGS.compactionAutomation = true',
      'setAdminCompactionAutomation(false)',
      'const c = String(getAdminCompactionAutomation())',
      "console.log(a + '|' + b + '|' + c)",
    ].join('; '))
    // Operational on → effective on; engineering flag off → effective off
    // even with the operational switch stored; false clears the stored value.
    expect(output).toBe('true,true|false|false')
    // The cleared value must not linger in the stored config file.
    const config = JSON.parse(readFileSync(configPath, 'utf-8'))
    expect(config.adminCompactionAutomation).toBeUndefined()
  })
})
