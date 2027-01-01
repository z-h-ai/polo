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
 *   - CrossMark is NEVER double-added (删不掉就不叠第二个 — Hermes 原则),
 *     not even when a second failed finish is queued while the first
 *     CrossMark add is still in flight (在飞竞态 — POO-678 发车修复转正);
 *   - the cache is bounded (LRU).
 */

// ---- Environment pin: MUST run before any repo import (CONFIG_DIR const). ----
// (`import type` is erased at runtime — it never loads repo code.)
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FeishuChannelContext } from '../connectors/feishu-message-channel'

const TEMP_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'poo664-reactions-'))
process.env.POLO_AI_CONFIG_DIR = TEMP_CONFIG_DIR

import { afterAll, beforeEach, describe, expect, test } from 'bun:test'

const { createFeishuReactionFeedback } = await import('../connectors/feishu-reactions')
const { resetFeishuChannelOrchestratorForTests } = await import('../connectors/feishu-channel-orchestrator')

const BIN_DIR = join(TEMP_CONFIG_DIR, 'bin')
const CLI = join(BIN_DIR, 'lark-cli')
const FAIL_CREATE = join(TEMP_CONFIG_DIR, 'fail-create')
const FAIL_ALL = join(TEMP_CONFIG_DIR, 'fail-all')

// Per-test LOG (and cnt) paths — the cross-test leak fix (CNB flake, POO-678
// follow-up). A test's FIFO queue may still hold trailing lark-cli children
// when its test function returns; each child appends to whatever path its
// env carries (`>>` recreates the file), and the product calls ctx() lazily
// per op — so a SHARED path let the previous test's trailing lines land
// inside the next test's assertion window (实证：前一用例的
// `--reaction-type CrossMark` list 行把本用例的 CrossMark 计数顶到 2；同一
// 机制还能让前一用例按文件态切换的 create 在 beforeEach 删掉 fail 标记之后
// 才做检查而意外成功). Each beforeEach freezes its OWN ctx closure over a
// private env snapshot (log/cnt paths included): an instance created in test
// N keeps calling test N's closure forever, so its late ops write into test
// N's dead file instead of the current window.
let testSeq = 0
let activeLogPath = ''
let activeCntPath = ''
/** The CURRENT test's frozen env snapshot — tests may derive a custom ctx
 * from it (e.g. a delayed CLI) and still write into this test's own files. */
let activeEnv: NodeJS.ProcessEnv = {}
let ctx: () => FeishuChannelContext = () => ({
  cliPath: CLI,
  home: TEMP_CONFIG_DIR,
  env: {} as NodeJS.ProcessEnv,
})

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
  writeFileSync(CLI, CLI_SCRIPT, { mode: 0o755 })
}

const readLog = (): string => activeLogPath && existsSync(activeLogPath) ? readFileSync(activeLogPath, 'utf-8') : ''
const resetLog = (): void => { try { rmSync(activeLogPath) } catch { /* absent */ } }
const argsLines = (): string[] => readLog().split('\n').filter(l => l.startsWith('args:'))

/** Poll until the FIFO queue drained the expected ops into the log. */
async function eventually(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`eventually: condition not met; log=${readLog()}`)
    await Bun.sleep(15)
  }
}

beforeEach(() => {
  testSeq += 1
  activeLogPath = join(TEMP_CONFIG_DIR, `calls-${testSeq}.log`)
  activeCntPath = join(TEMP_CONFIG_DIR, `cnt-${testSeq}`)
  const env = { ...process.env, HOME: TEMP_CONFIG_DIR } as NodeJS.ProcessEnv
  env.U7_LOG = activeLogPath
  env.U7_FAIL_CREATE = FAIL_CREATE
  env.U7_FAIL_ALL = FAIL_ALL
  env.U7_CNT = activeCntPath
  activeEnv = env
  // FROZEN per-test closure: instances created in THIS test keep writing into
  // THIS test's files even when their trailing ops run late (inside the next
  // test's window). Rebinding the shared `ctx` binding per beforeEach is what
  // makes the per-instance pinning work — do not hoist it back to one shared
  // factory reading module state at call time.
  ctx = () => ({ cliPath: CLI, home: TEMP_CONFIG_DIR, env })
  writeCli()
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

  test('a second failed finish queued while the first CrossMark add is in flight adds it exactly once (在飞竞态钉测)', async () => {
    // A delayed fake CLI (~150ms per op) opens a REAL in-flight window: the
    // first finish's CrossMark create has ECHOED into the log long before its
    // envelope lands in the cache, so the second finish is queued while the
    // first add is still running. The CrossMark decision must be made at JOB
    // execution time (the FIFO guarantees the earlier job — and its cache
    // write — completed), not from the finish-time snapshot alone.
    const slowCli = join(BIN_DIR, 'lark-cli-slow')
    writeFileSync(
      slowCli,
      CLI_SCRIPT.replace('echo "args: $*" >> "$U7_LOG"', 'echo "args: $*" >> "$U7_LOG"\nsleep 0.15'),
      { mode: 0o755 },
    )
    const feedback = createFeishuReactionFeedback(() => ({ cliPath: slowCli, home: TEMP_CONFIG_DIR, env: activeEnv }))
    await feedback.start([{ channelId: 'ou_x', messageId: 'om-7' }])
    await eventually(() => argsLines().some(l => l.includes('reactions create')))
    await feedback.finish([{ channelId: 'ou_x', messageId: 'om-7' }], { kind: 'failed', category: 'network', offerRetry: true })
    // Fires while the first CrossMark create is mid-flight (echoed, ~150ms
    // before its envelope is cached) — the second finish snapshots no
    // CrossMark yet.
    await eventually(() => argsLines().filter(l => l.includes('emoji_type')).length >= 2)
    await feedback.finish([{ channelId: 'ou_x', messageId: 'om-7' }], { kind: 'failed', category: 'network', offerRetry: true })
    // Deterministic drain SENTINEL: a final succeeded finish enqueues a last
    // job behind everything. By FIFO, once job 3's ops are echoing (its 3rd
    // delete), job 2 has FULLY completed — including a buggy second
    // CrossMark create, whose echo necessarily precedes job 3's first spawn.
    // Counting only after that echo keeps the assertion final in both the
    // fixed and the unfixed sequencing (a bare "N deletes" check is NOT
    // final: the unfixed job 2 creates its extra CrossMark after its delete).
    await feedback.finish([{ channelId: 'ou_x', messageId: 'om-7' }], { kind: 'succeeded' })
    await eventually(
      () => argsLines().filter(l => l.includes('reactions delete') && l.includes('om-7')).length >= 3,
      8_000,
    )
    const crossCreates = argsLines().filter(l => l.includes('emoji_type') && l.includes('CrossMark'))
    expect(crossCreates).toHaveLength(1)
  }, 15_000)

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
    const cntFile = activeCntPath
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
    // The om-c SCOPING is load-bearing: the om-a phase's trailing children
    // (its fallback delete/list) may still be draining when resetLog() wipes
    // the file — unscoped, that noise would satisfy eventually() early or
    // shift the first delete/list indices (same leak class as the cross-test
    // one; observed red under amplified spawn latency).
    resetLog()
    await feedback.finish([{ channelId: 'ou_x', messageId: 'om-c' }], { kind: 'succeeded' })
    await eventually(() => argsLines().some(l => l.includes('reactions delete') && l.includes('om-c')))
    const typedDelete = argsLines().find(l => l.includes('reactions delete') && l.includes('om-c'))!
    expect(typedDelete).toContain('--message-id om-c')
    expect(typedDelete).toMatch(/--reaction-id rid-\d+/)
    const omCLines = argsLines().filter(l => l.includes('om-c'))
    const firstDeleteIdx2 = omCLines.findIndex(l => l.includes('reactions delete'))
    const firstListIdx2 = omCLines.findIndex(l => l.includes('reactions list'))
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
