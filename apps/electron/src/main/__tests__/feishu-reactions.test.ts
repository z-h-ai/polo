/**
 * POO-664 U3 — the Feishu reaction feedback, ISOLATED (own process, the
 * *.isolated.ts lane discipline): a FAKE lark-cli shell script records every
 * `im reactions` invocation and returns the (tolerantly parsed) envelopes:
 *
 *   - create → the returned reaction_id is CACHED; delete uses the cached id;
 *   - a cache miss on removal falls back to `im reactions list` (app-owned
 *     records only) and deletes through it;
 *   - a failing create (non-zero exit) is swallowed — the channel never
 *     rejects (表情失败绝不阻塞主链);
 *   - CrossMark is NEVER double-added (删不掉就不叠第二个 — Hermes 原则);
 *   - the cache is bounded (LRU).
 */

// ---- Environment pin: MUST run before any repo import (CONFIG_DIR const). ----
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const TEMP_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'poo664-reactions-'))
process.env.POLO_AI_CONFIG_DIR = TEMP_CONFIG_DIR

import { afterAll, beforeEach, describe, expect, test } from 'bun:test'

const { createFeishuReactionFeedback } = await import('../connectors/feishu-reactions')
const { resetFeishuChannelOrchestratorForTests } = await import('../connectors/feishu-channel-orchestrator')

const BIN_DIR = join(TEMP_CONFIG_DIR, 'bin')
const CLI = join(BIN_DIR, 'lark-cli')
const LOG = join(TEMP_CONFIG_DIR, 'calls.log')
const FAIL_CREATE = join(TEMP_CONFIG_DIR, 'fail-create')
const FAIL_ALL = join(TEMP_CONFIG_DIR, 'fail-all')

const CLI_SCRIPT = `#!/bin/sh
echo "args: $*" >> "$U7_LOG"
if [ -f "$U7_FAIL_ALL" ]; then exit 9; fi
if [ "$1 $2 $3" = "im reactions create" ]; then
  if [ -f "$U7_FAIL_CREATE" ]; then exit 5; fi
  n=$(cat "$U7_CNT" 2>/dev/null || echo 0)
  n=$((n+1))
  echo "$n" > "$U7_CNT"
  echo "{\\"ok\\":true,\\"data\\":{\\"reaction_id\\":\\"rid-$n\\"}}"
  exit 0
fi
if [ "$1 $2 $3" = "im reactions list" ]; then
  echo '{"ok":true,"data":{"items":[{"reaction_id":"rid-listed","operator_type":"app"},{"reaction_id":"rid-user","operator_type":"user"}]}}'
  exit 0
fi
echo '{"ok":true}'
exit 0
`

function writeCli(): void {
  mkdirSync(BIN_DIR, { recursive: true })
  process.env.U7_LOG = LOG
  process.env.U7_FAIL_CREATE = FAIL_CREATE
  process.env.U7_FAIL_ALL = FAIL_ALL
  process.env.U7_CNT = join(TEMP_CONFIG_DIR, 'cnt')
  writeFileSync(CLI, CLI_SCRIPT, { mode: 0o755 })
}

const readLog = (): string => existsSync(LOG) ? readFileSync(LOG, 'utf-8') : ''
const resetLog = (): void => { try { rmSync(LOG) } catch { /* absent */ } }
const argsLines = (): string[] => readLog().split('\n').filter(l => l.startsWith('args:'))

/** Poll until the FIFO queue drained the expected ops into the log. */
async function eventually(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`eventually: condition not met; log=${readLog()}`)
    await Bun.sleep(15)
  }
}

const ctx = () => ({
  cliPath: CLI,
  home: TEMP_CONFIG_DIR,
  env: { ...process.env, HOME: TEMP_CONFIG_DIR } as NodeJS.ProcessEnv,
})

beforeEach(() => {
  writeCli()
  resetLog()
  try { rmSync(FAIL_CREATE) } catch { /* absent */ }
  try { rmSync(FAIL_ALL) } catch { /* absent */ }
})

afterAll(() => {
  rmSync(TEMP_CONFIG_DIR, { recursive: true, force: true })
})

describe('feishu reaction feedback (POO-664 U3)', () => {
  test('create caches the reaction_id; finish(succeeded) deletes through the cached id', async () => {
    const feedback = createFeishuReactionFeedback(ctx)
    await feedback.start([{ channelId: 'ou_x', messageId: 'om-1' }])
    await eventually(() => argsLines().some(l => l.includes('reactions create')))
    await feedback.finish([{ channelId: 'ou_x', messageId: 'om-1' }], { kind: 'succeeded' })
    await eventually(() => argsLines().some(l => l.includes('reactions delete')))
    const create = argsLines().find(l => l.includes('reactions create'))!
    expect(create).toContain('--message-id om-1')
    expect(create).toContain(`--data {"reaction_type":{"emoji_type":"Typing"}}`)
    const del = argsLines().find(l => l.includes('reactions delete'))!
    expect(del).toContain('--message-id om-1')
    expect(del).toMatch(/--reaction-id rid-\d+/)
    // The Typing removal used the CACHED id (no list before it).
    const firstDeleteIdx = argsLines().findIndex(l => l.includes('reactions delete'))
    const firstListIdx = argsLines().findIndex(l => l.includes('reactions list'))
    expect(firstDeleteIdx).toBeGreaterThanOrEqual(0)
    // A later list may appear (the CrossMark sweep's cache-miss fallback) —
    // but it never precedes the cached-id delete.
    expect(firstListIdx === -1 || firstListIdx > firstDeleteIdx).toBe(true)
  })

  test('cache miss on removal → list fallback (app-owned records only), then delete', async () => {
    const feedback = createFeishuReactionFeedback(ctx)
    // No start — the cache is empty for om-2.
    await feedback.finish([{ channelId: 'ou_x', messageId: 'om-2' }], { kind: 'replied' })
    await eventually(() => argsLines().some(l => l.includes('reactions delete')))
    expect(argsLines().some(l => l.includes('reactions list'))).toBe(true)
    const del = argsLines().find(l => l.includes('reactions delete'))!
    expect(del).toContain('--reaction-id rid-listed')
    // The user's own reaction (operator_type user) is never touched.
    expect(readLog()).not.toContain('rid-user')
  })

  test('a failing create is swallowed — the channel never rejects (非阻塞红线)', async () => {
    writeFileSync(FAIL_CREATE, 'x')
    const feedback = createFeishuReactionFeedback(ctx)
    // Must resolve (no throw) despite the non-zero create exit.
    await feedback.start([{ channelId: 'ou_x', messageId: 'om-3' }])
    await eventually(() => argsLines().filter(l => l.includes('reactions create')).length >= 1)
    // finish(succeeded) still runs its cleanup honestly.
    await feedback.finish([{ channelId: 'ou_x', messageId: 'om-3' }], { kind: 'succeeded' })
    await eventually(() => argsLines().some(l => l.includes('reactions list')))
  })

  test('failed outcome swaps Typing for CrossMark; CrossMark is NEVER double-added', async () => {
    const feedback = createFeishuReactionFeedback(ctx)
    await feedback.start([{ channelId: 'ou_x', messageId: 'om-4' }])
    await eventually(() => argsLines().some(l => l.includes('reactions create')))
    await feedback.finish([{ channelId: 'ou_x', messageId: 'om-4' }], { kind: 'failed', category: 'network', offerRetry: true })
    await eventually(() => argsLines().filter(l => l.includes('emoji_type')).length >= 2)
    const crossAdds = argsLines().filter(l => l.includes('CrossMark'))
    expect(crossAdds).toHaveLength(1)
    // A SECOND failed finish on the same message must not add another CrossMark.
    await feedback.finish([{ channelId: 'ou_x', messageId: 'om-4' }], { kind: 'failed', category: 'network', offerRetry: true })
    await Bun.sleep(200)
    expect(argsLines().filter(l => l.includes('CrossMark'))).toHaveLength(1)
  })

  test('a broken CrossMark add is not retried (删不掉就不叠第二个)', async () => {
    writeFileSync(FAIL_CREATE, 'x')
    const feedback = createFeishuReactionFeedback(ctx)
    await feedback.start([{ channelId: 'ou_x', messageId: 'om-5' }])
    await eventually(() => argsLines().filter(l => l.includes('reactions create')).length >= 1)
    await feedback.finish([{ channelId: 'ou_x', messageId: 'om-5' }], { kind: 'failed', category: 'generic', offerRetry: false })
    await eventually(() => argsLines().filter(l => l.includes('CrossMark')).length >= 1)
    const crossAttempts = argsLines().filter(l => l.includes('CrossMark')).length
    await Bun.sleep(150)
    expect(argsLines().filter(l => l.includes('CrossMark'))).toHaveLength(crossAttempts)
  })

  test('the cache is a bounded LRU (maxEntries honored)', async () => {
    const feedback = createFeishuReactionFeedback(ctx, { maxEntries: 2 })
    const cntFile = process.env.U7_CNT!
    const cnt = (): number => existsSync(cntFile) ? Number(readFileSync(cntFile, 'utf-8').trim()) : 0
    for (const mid of ['om-a', 'om-b', 'om-c']) {
      await feedback.start([{ channelId: 'ou_x', messageId: mid }])
      await eventually(() => argsLines().filter(l => l.includes(`--message-id ${mid}`)).length >= 1)
    }
    // All three creates RESOLVED (the envelope — and thus the cache write —
    // happened) before the eviction assertions.
    await eventually(() => cnt() >= 3)
    // om-a's entry was evicted: finishing it must fall back to the LIST.
    resetLog()
    await feedback.finish([{ channelId: 'ou_x', messageId: 'om-a' }], { kind: 'succeeded' })
    await eventually(() => argsLines().some(l => l.includes('reactions list')))
    await Bun.sleep(120) // the fallback delete drains before the next phase
    // om-c (still cached) deletes through its cached id — the Typing sweep
    // never needed the list (only the CrossMark sweep's cache miss may list).
    resetLog()
    await feedback.finish([{ channelId: 'ou_x', messageId: 'om-c' }], { kind: 'succeeded' })
    await eventually(() => argsLines().some(l => l.includes('reactions delete')))
    const typedDelete = argsLines().find(l => l.includes('reactions delete'))
    expect(typedDelete).toContain('--message-id om-c')
    expect(typedDelete).toMatch(/--reaction-id rid-\d+/)
    const firstDeleteIdx2 = argsLines().findIndex(l => l.includes('reactions delete'))
    const firstListIdx2 = argsLines().findIndex(l => l.includes('reactions list'))
    expect(firstListIdx2 === -1 || firstListIdx2 > firstDeleteIdx2).toBe(true)
  })

  test('start during an in-flight create is a no-op (防重入)', async () => {
    writeFileSync(FAIL_ALL, 'x') // slow-fail: every op exits non-zero immediately — still serializes
    const feedback = createFeishuReactionFeedback(ctx)
    await feedback.start([{ channelId: 'ou_x', messageId: 'om-6' }])
    await feedback.start([{ channelId: 'ou_x', messageId: 'om-6' }])
    await Bun.sleep(150)
    // Exactly ONE create was attempted for om-6 (the re-entry skipped).
    const creates = argsLines().filter(l => l.includes('reactions create') && l.includes('om-6'))
    expect(creates).toHaveLength(1)
  })
})

// Keep the shared singletons quiet (isolated-lane discipline).
resetFeishuChannelOrchestratorForTests()
