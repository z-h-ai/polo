/**
 * POO-435 (review R9) — the automation run's thinking-level gate must judge
 * against the RE-PARSED stored policy, not the raw config value: a corrupt
 * stored policy counts as "no policy" (the run proceeds), while a valid
 * policy that denies the level still fails the run loudly. Mutating the gate
 * back to the raw `getAdminThinkingPolicy()` value must turn this red (the
 * corrupt object becomes truthy and `isCallerLevelAllowed` denies it).
 *
 * Isolated file: it sets POLO_AI_CONFIG_DIR to a throwaway root so the
 * stored-policy setter never touches the developer's real config.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const configRoot = mkdtempSync(join(tmpdir(), 'poo435-automation-policy-'))
mkdirSync(configRoot, { recursive: true })
// The real bundled defaults (loadConfigDefaults expects the full shape).
copyFileSync(join(import.meta.dir, '../../../../apps/electron/resources/config-defaults.json'), join(configRoot, 'config-defaults.json'))
writeFileSync(join(configRoot, 'config.json'), JSON.stringify({ workspaces: [] }))
process.env.POLO_AI_CONFIG_DIR = configRoot

const { SessionManager, setSessionPlatform } = await import('./SessionManager')
const { setAdminThinkingPolicy } = await import('@polo-ai/shared/config')

const workspaceRoot = mkdtempSync(join(tmpdir(), 'poo435-automation-policy-ws-'))
const workspace = { id: 'ws_auto', name: 'Auto', rootPath: workspaceRoot, createdAt: Date.now() } as any

setSessionPlatform({
  appRootPath: workspaceRoot,
  resourcesPath: workspaceRoot,
  isPackaged: false,
  logger: { info() {}, warn() {}, error() {}, debug() {} },
} as any)

let sm: InstanceType<typeof SessionManager>

beforeEach(() => {
  sm = new SessionManager({ workspace } as any)
})

afterEach(async () => {
  setAdminThinkingPolicy(undefined)
  await sm.flushAllSessions().catch(() => {})
  rmSync(join(workspaceRoot, 'sessions'), { recursive: true, force: true })
})

test('a corrupt stored policy counts as "no policy" — the automation run is not rejected', async () => {
  // Corrupt on purpose: truthy config value, but not a valid policy.
  setAdminThinkingPolicy({ nope: true } as never)
  let errorMessage: string | undefined
  try {
    await sm.executePromptAutomation({
      workspaceId: workspace.id,
      workspaceRootPath: workspaceRoot,
      prompt: 'hello',
      thinkingLevel: 'low',
      automationName: 'r9-corrupt-policy',
    } as never)
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : String(error)
  }
  // The run may still fail downstream (no real connection in this harness) —
  // the PIN is that it must not fail with the thinking-level rejection.
  expect(errorMessage ?? '').not.toContain('THINKING_LEVEL_NOT_ALLOWED')
})

test('a valid policy that denies the level still fails the run loudly', async () => {
  setAdminThinkingPolicy({ version: 1, defaultLevel: 'max', callerOverride: 'denied' })
  let errorMessage: string | undefined
  try {
    await sm.executePromptAutomation({
      workspaceId: workspace.id,
      workspaceRootPath: workspaceRoot,
      prompt: 'hello',
      thinkingLevel: 'low',
      automationName: 'r9-denied-level',
    } as never)
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : String(error)
  }
  expect(errorMessage).toContain('THINKING_LEVEL_NOT_ALLOWED')
})
