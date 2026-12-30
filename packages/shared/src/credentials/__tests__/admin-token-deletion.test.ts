import { afterAll, describe, expect, it } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Environment closure (POO-333 组E): the credential backend resolves its store
 * from `process.env.POLO_AI_CONFIG_DIR` at module load (config/paths.ts), with
 * a constructor-time `POLO_AI_SHARED_CREDENTIALS_DIR` override. This test used
 * to rely on an external harness pre-setting HOME/POLO_AI_CONFIG_DIR, so a
 * plain `bun test ./…` ran against the real `~/.polo-ai` store. The test now
 * builds its own throwaway config directory before the product module is
 * imported, so the store only ever lives in this sandbox. (bun caches
 * `os.homedir()` from the process HOME, so the closure is asserted on the
 * sandbox directory itself rather than on a rewritten HOME.)
 */
const sandboxConfigDir = mkdtempSync(join(tmpdir(), 'polo-admin-token-deletion-store-'))
const previousEnv = {
  POLO_AI_CONFIG_DIR: process.env.POLO_AI_CONFIG_DIR,
  POLO_AI_SHARED_CREDENTIALS_DIR: process.env.POLO_AI_SHARED_CREDENTIALS_DIR,
}
process.env.POLO_AI_CONFIG_DIR = sandboxConfigDir
delete process.env.POLO_AI_SHARED_CREDENTIALS_DIR

// Dynamic import on purpose: `../manager` → secure-storage → config/paths
// captures POLO_AI_CONFIG_DIR at module load, so the env above must already
// be in place when it evaluates.
const { CredentialManager } = await import('../manager')

afterAll(() => {
  if (previousEnv.POLO_AI_CONFIG_DIR === undefined) delete process.env.POLO_AI_CONFIG_DIR
  else process.env.POLO_AI_CONFIG_DIR = previousEnv.POLO_AI_CONFIG_DIR
  if (previousEnv.POLO_AI_SHARED_CREDENTIALS_DIR === undefined) delete process.env.POLO_AI_SHARED_CREDENTIALS_DIR
  else process.env.POLO_AI_SHARED_CREDENTIALS_DIR = previousEnv.POLO_AI_SHARED_CREDENTIALS_DIR
  chmodSync(sandboxConfigDir, 0o700)
  rmSync(sandboxConfigDir, { recursive: true, force: true })
})

describe('R5FIX-01 durable Admin token deletion', () => {
  // CNB runner（linux 容器）以 root 跑（-u root）：chmod 权限位对 root 不生效，本用例的「权限位失效→可读写/可读」语义在 root 下不可构造——显式跳过（darwin/GHA 常规用户环境照常断言；CNB run cnb-2bo-1kb41jlt4）。
  it.skipIf(process.getuid?.() === 0)('propagates a real owned-directory write failure, then deletes after explicit recovery', async () => {
    const dir = process.env.POLO_AI_CONFIG_DIR!
    expect(dir).toBe(sandboxConfigDir)
    expect(dir.startsWith(tmpdir())).toBe(true)
    const manager = new CredentialManager()
    await manager.setAdminTokens({ accessToken: 'fixture-access', refreshToken: 'fixture-refresh',
      expiresAt: Date.now() + 60000, userId: 'fixture-user', username: 'fixture-user' })
    const file = readdirSync(dir).find(name => name.endsWith('.enc'))!
    expect(file).toBeTruthy()
    const before = readFileSync(join(dir, file))
    chmodSync(dir, 0o500)
    try {
      await expect(manager.deleteAdminTokens()).rejects.toThrow()
      expect(readFileSync(join(dir, file)).equals(before)).toBe(true)
      expect((await manager.getAdminTokens())?.userId).toBe('fixture-user')
    } finally { chmodSync(dir, 0o700) }
    expect(await manager.deleteAdminTokens()).toBe(true)
    expect(await manager.getAdminTokens()).toBeNull()
  })
})

it('R5FIX-01 never treats an unreadable store as confirmed deletion', async () => {
  const { writeFileSync: writeFileSyncFromImport } = await import('node:fs')
  const dir = process.env.POLO_AI_CONFIG_DIR!
  expect(dir).toBe(sandboxConfigDir)
  const manager = new CredentialManager()
  await manager.setAdminTokens({ accessToken: 'fixture-access', refreshToken: 'fixture-refresh',
    expiresAt: Date.now() + 60000, userId: 'fixture-user', username: 'fixture-user' })
  const file = join(dir, readdirSync(dir).find(name => name.endsWith('.enc'))!)
  const original = readFileSync(file)
  try {
    writeFileSyncFromImport(file, 'invalid-encrypted-store')
    await expect(manager.deleteAdminTokens()).rejects.toThrow()
  } finally { writeFileSyncFromImport(file, original) }
})
