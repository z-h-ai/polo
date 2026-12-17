import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * POO-400 DEFECT-01 regression: the browser fast layer's session-side
 * credential resolver must read the CredentialManager store by its real
 * credential Id (`{ type: 'llm_api_key', connectionSlug }`) — the exact key
 * admin connections are written under. The pre-fix implementation parsed a
 * config-store key string (`llm::<slug>::api_key`) with
 * `accountToCredentialId`, which always returned null, so the fast layer was
 * permanently unavailable in managed deployments.
 *
 * Environment closure (same pattern as
 * `shared/src/credentials/__tests__/admin-token-deletion.test.ts`): build a
 * throwaway store directory before the product module is imported so the
 * singleton credential manager only ever lives in this sandbox.
 */
const sandboxStoreDir = mkdtempSync(join(tmpdir(), 'polo-session-credential-value-'))
mkdirSync(sandboxStoreDir, { recursive: true, mode: 0o700 })
const previousEnv = {
  POLO_AI_CONFIG_DIR: process.env.POLO_AI_CONFIG_DIR,
  POLO_AI_SHARED_CREDENTIALS_DIR: process.env.POLO_AI_SHARED_CREDENTIALS_DIR,
}
process.env.POLO_AI_CONFIG_DIR = sandboxStoreDir
delete process.env.POLO_AI_SHARED_CREDENTIALS_DIR

// Dynamic import on purpose: the credential backend captures the sandbox
// directory at module load, so the env above must already be in place.
const { resolveSessionCredentialValue } = await import('../SessionManager')
const { getCredentialManager } = await import('@polo-ai/shared/credentials')

afterAll(() => {
  if (previousEnv.POLO_AI_CONFIG_DIR === undefined) delete process.env.POLO_AI_CONFIG_DIR
  else process.env.POLO_AI_CONFIG_DIR = previousEnv.POLO_AI_CONFIG_DIR
  if (previousEnv.POLO_AI_SHARED_CREDENTIALS_DIR === undefined) delete process.env.POLO_AI_SHARED_CREDENTIALS_DIR
  else process.env.POLO_AI_SHARED_CREDENTIALS_DIR = previousEnv.POLO_AI_SHARED_CREDENTIALS_DIR
  rmSync(sandboxStoreDir, { recursive: true, force: true })
})

describe('POO-400 DEFECT-01 resolveSessionCredentialValue', () => {
  it('returns the stored llm_api_key value for the connection credential Id', async () => {
    // Sandbox closure (same pattern as admin-token-deletion.test.ts): the
    // store env var must point at this throwaway directory under tmpdir, and
    // credential files (.enc) must land inside it — never in ~/.polo-ai.
    expect(process.env.POLO_AI_CONFIG_DIR).toBe(sandboxStoreDir)
    expect(sandboxStoreDir.startsWith(tmpdir())).toBe(true)
    await getCredentialManager().setLlmApiKey('s1', 'private-managed-test-key')
    expect(readdirSync(sandboxStoreDir).some(name => name.endsWith('.enc'))).toBeTrue()
    expect(await resolveSessionCredentialValue({ type: 'llm_api_key', connectionSlug: 's1' }))
      .toBe('private-managed-test-key')
  })

  it('returns null for a connection with no stored credential', async () => {
    expect(await resolveSessionCredentialValue({ type: 'llm_api_key', connectionSlug: 'no-such-slug' }))
      .toBeNull()
  })
})

/**
 * Textual contract for the DEFECT-01 seam (same source-reading pattern as
 * shared's pi-browser-tool-toggle.test.ts): the fast layer must be wired to
 * the credential-Id resolver, and the resolver must be invoked with the
 * connection's credential Id. Type checking alone cannot tell a reverted
 * string-parsing wiring from the fixed one, so pin the source text here.
 */
describe('POO-400 DEFECT-01 wiring (source contract)', () => {
  const sessionManagerSource = readFileSync(join(__dirname, '..', 'SessionManager.ts'), 'utf-8')
  const fastDeciderSource = readFileSync(
    join(__dirname, '../../../../..', 'packages/shared/src/agent/browser-fast-decider.ts'),
    'utf-8')

  it('wires the fast layer to resolveSessionCredentialValue (no accountToCredentialId parsing)', () => {
    expect(sessionManagerSource).toContain('resolveApiKey: resolveSessionCredentialValue,')
    expect(sessionManagerSource).not.toContain('accountToCredentialId')
  })

  it('invokes the resolver with the connection credential Id', () => {
    expect(fastDeciderSource)
      .toContain("deps.resolveApiKey({ type: 'llm_api_key', connectionSlug: connection.slug })")
    // The resolver parameter must be a CredentialId, not a config-store key string.
    expect(fastDeciderSource)
      .toContain('resolveApiKey: (id: CredentialId) => Promise<string | null>')
  })
})
