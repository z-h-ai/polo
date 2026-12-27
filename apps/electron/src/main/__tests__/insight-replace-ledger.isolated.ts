/**
 * POO-516 R2 — the REAL first-insight handler path (maybeStartFirstInsightRun,
 * the exported production entry both the RPC and the connect-success trigger
 * use), against REAL device preferences (isolated lane — POLO_AI_CONFIG_DIR
 * pinned before any repo module loads):
 *
 *  - replace semantics: run 2 supersedes run 1's observation — the stale
 *    entry is REMOVED via the LEDGER-FREE removal (an entry the ENGINE
 *    supersedes is NOT a user deletion; ledgering it would make 删掉不补
 *    permanent for the engine's own past output — the reviewer's repro (c));
 *  - budget: EMPTY runs (nothing connected) do not consume the per-space
 *    quota; a run with a real hit reserves exactly once (R2 P2 空跑不烧额度).
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const TEMP_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'poo516-r2-insight-'))
process.env.POLO_AI_CONFIG_DIR = TEMP_CONFIG_DIR

const { maybeStartFirstInsightRun } = await import('../handlers/first-run')
const prefs = await import('@polo-ai/shared/config')
const { createProductSpaceContextKey } = await import('@polo-ai/shared/product-spaces')
const { upsertConnectorInstance } = await import('@polo-ai/shared/connectors/storage')
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'

/**
 * A fake lark-cli (the driver's GUARDED POO_TEST_LARK_CLI seam): `auth
 * status` reports the user identity ready; `docs +search` answers one fixed
 * hit — the engine's search phase then produces REAL hits and the run
 * reserves exactly like production.
 */
function writeFakeLarkCli(root: string): string {
  const cliPath = join(root, 'fake-bin', 'lark-cli')
  mkdirSync(join(root, 'fake-bin'), { recursive: true })
  writeFileSync(cliPath, `#!/bin/sh
case "$1 $2" in
  "auth status")
    echo '{"ok":true,"appId":"cli_fake","identities":{"bot":{"status":"ready","available":true},"user":{"status":"ready","available":true,"open_id":"ou_x"}},"identity":"user"}'
    exit 0 ;;
  "docs +search")
    echo '{"ok":true,"items":[{"title":"Q3 报价单","url":"https://example.invalid/d","snippet":"运费条款"}]}'
    exit 0 ;;
esac
echo "unexpected: $*" >&2
exit 9
`, { mode: 0o755 })
  chmodSync(cliPath, 0o755)
  return cliPath
}

const CLI_ROOT = mkdtempSync(join(tmpdir(), 'poo516-r2-cli-'))
const fakeCli = writeFakeLarkCli(CLI_ROOT)
// R2: bun test's env isolation makes the POO_TEST_LARK_CLI seam unreliable
// across module graphs — use the RESOURCES BASE channel instead (the same
// injection the dingtalk/dws fixtures ride): <base>/resources/bin/<plat>/lark-cli.
const platformKey = `${process.platform}-${process.arch}`
const stagedCli = join(CLI_ROOT, 'resources', 'bin', platformKey, 'lark-cli')
mkdirSync(join(CLI_ROOT, 'resources', 'bin', platformKey), { recursive: true })
writeFileSync(stagedCli, readFileSync(fakeCli), { mode: 0o755 })
chmodSync(stagedCli, 0o755)
process.env.POLO_AI_RESOURCES_BASE = CLI_ROOT

/** A stub RPC server — progress pushes are PRINTED (run diagnosis). */
const progressSeen: string[] = []
function fakeServer(): unknown {
  return {
    push: (_channel: unknown, _target: unknown, payload: { state?: string }) => {
      progressSeen.push(payload?.state ?? '?')
    },
    handle: () => {},
    invokeClient: async () => {},
  }
}

function fakeSessionManager(completion: () => Promise<string>): never {
  return {
    runHeadlessCompletion: async () => completion(),
    getSessions: () => [],
  } as never
}

afterEach(() => {
  rmSync(join(TEMP_CONFIG_DIR, 'preferences.json'), { force: true })
})

describe('first-insight replace + budget (R2, real handler path)', () => {
  test('run 2 supersedes run 1 WITHOUT writing the user-deletion ledger', async () => {
    const triple = { accountId: 'acc-r2' as never, productSpaceId: 'space-r2' as never, workspaceId: 'ws-r2' }
    const key = createProductSpaceContextKey(triple.accountId, triple.productSpaceId)
    // A CONNECTED feishu row — the data plane joins the run (the fake CLI
    // answers the search), so the run reaches hits and reserves for real.
    upsertConnectorInstance('acc-r2', 'space-r2', { connectorId: 'feishu', status: 'connected' })

    let answer = 0
    const start = (completion: () => Promise<string>): Promise<string> => {
      const started = maybeStartFirstInsightRun({
        server: fakeServer() as never,
        sessionManager: fakeSessionManager(async () => (answer += 1) === 1
          ? JSON.stringify({ entries: ['最近在看报价单'], suggestions: [] })
          : JSON.stringify({ entries: ['最近在看周报'], suggestions: [] })),
        triple,
      }) as unknown as boolean
      expect(started).toBe(true)
      // The run's `done` settles before writeInsightNotes returns to the
      // engine loop — wait for the notes to reflect the FINAL run.
      return new Promise(resolve => {
        const t0 = Date.now()
        const poll = (): void => {
          const notes = prefs.getUserNoteEntries(key).map(e => e.text)
          if (notes.includes('最近在看周报')) return resolve('run2 landed')
          if (Date.now() - t0 > 4000) {
            console.log('[replace] poll timeout — notes so far:', JSON.stringify(notes), '| runCount:', prefs.getSetupEntry(key).insightRunCount, '| progress:', JSON.stringify(progressSeen))
            return resolve('timeout')
          }
          setTimeout(poll, 10)
        }
        setTimeout(poll, 10)
      })
    }

    await start(async () => JSON.stringify({ entries: ['最近在看报价单'], suggestions: [] }))
    expect(prefs.getUserNoteEntries(key).map(e => e.text)).toEqual(['最近在看报价单'])
    // Run 2 supersedes: run 1's stale entry is gone, the fresh one is in.
    await start(async () => JSON.stringify({ entries: ['最近在看周报'], suggestions: [] }))
    const notes = prefs.getUserNoteEntries(key).map(e => e.text)
    console.log('[replace] notes after run 2:', JSON.stringify(notes), '| ledger:', JSON.stringify(prefs.getDismissedInsightIds(key)))
    expect(notes).toEqual(['最近在看周报'])
    // THE assertion: the engine's own superseded entry is NOT in the 删掉不补 ledger.
    expect(prefs.getDismissedInsightIds(key)).toEqual([])
  })

  test('R3.5 裁决: 升级用户场景 — connected 行预置 → autoStart 起跑一次（runCount 1、交底条目落地）', async () => {
    const triple = { accountId: 'acc-up' as never, productSpaceId: 'space-up' as never, workspaceId: 'ws-up' }
    const key = createProductSpaceContextKey(triple.accountId, triple.productSpaceId)
    // An UPGRADED user: the connector row already says connected (the SETUP
    // window never shows for them); no insightDoneAt → the auto-run fires.
    upsertConnectorInstance('acc-up', 'space-up', { connectorId: 'feishu', status: 'connected' })
    const { autoStartInsightForUpgradedScope } = await import('../handlers/connectors')
    const started = await autoStartInsightForUpgradedScope({
      server: fakeServer() as never,
      sessionManager: fakeSessionManager(async () => JSON.stringify({ entries: ['最近在看报价单'], suggestions: [] })),
      accountId: 'acc-up',
      productSpaceId: 'space-up',
      workspaceId: 'ws-up',
    })
    console.log('[upgrade] auto-run started:', started)
    expect(started).toBe(true)
    // The engine runs ONCE: the note lands, the budget counts exactly one.
    await new Promise(resolve => setTimeout(resolve, 300))
    const notes = prefs.getUserNoteEntries(key).map(e => e.text)
    console.log('[upgrade] notes:', JSON.stringify(notes), '| runCount:', prefs.getSetupEntry(key).insightRunCount)
    expect(notes).toEqual(['最近在看报价单'])
    expect(prefs.getSetupEntry(key).insightRunCount).toBe(1)
    // A SECOND boot auto-run does NOT re-run (insightDoneAt now set).
    const again = await autoStartInsightForUpgradedScope({
      server: fakeServer() as never,
      sessionManager: fakeSessionManager(async () => JSON.stringify({ entries: ['x'], suggestions: [] })),
      accountId: 'acc-up',
      productSpaceId: 'space-up',
      workspaceId: 'ws-up',
    })
    expect(again).toBe(false)
    expect(prefs.getUserNoteEntries(key).map(e => e.text)).toEqual(['最近在看报价单'])
  })

  test('EMPTY runs (nothing connected) do not consume the per-space quota', async () => {
    const triple = { accountId: 'acc-r2b' as never, productSpaceId: 'space-r2b' as never, workspaceId: 'ws-r2b' }
    const key = createProductSpaceContextKey(triple.accountId, triple.productSpaceId)
    // The fake sessionManager has no data planes bound → sources list is empty → 'empty' run.
    const started = maybeStartFirstInsightRun({
      server: fakeServer() as never,
      sessionManager: fakeSessionManager(async () => JSON.stringify({ entries: ['x'], suggestions: [] })),
      triple,
    })
    // No connector store rows in this isolated config → sources.length === 0 → the helper refuses to spawn.
    expect(started).toBe(false)
    console.log('[budget] empty-space start refused, insightRunCount =', prefs.getSetupEntry(key).insightRunCount ?? 0)
    expect(prefs.getSetupEntry(key).insightRunCount ?? 0).toBe(0)
  })
})
