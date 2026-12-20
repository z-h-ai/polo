import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MAX_UNAUTHORIZED_ATTEMPTS,
  PENDING_SHARE_REVOKE_MAX_AGE_MS,
  PENDING_SHARE_REVOKES_DIR_NAME,
  PendingShareRevokeQueue,
  RETRY_BACKOFF_BASE_MS,
  RETRY_BACKOFF_MAX_MS,
  backoffDelayForAttempts,
  isTerminalRevokeStatus,
  pendingShareRevokeFilePath,
  readPendingShareRevokeRecord,
  writePendingShareRevokeRecord,
  type PendingShareRevokeRecord,
} from './pending-share-revokes.ts'

// POO-432 (BUG-001): the pending-share-revoke queue. A record is durably
// written BEFORE deleteSession declares the deletion (invariant P); the queue
// then retries the revoke until the share service confirms (2xx), reports the
// share gone (404), rejects the token three times in a row (401), or the
// record ages out (90 days). Everything below injects fetch / viewerUrl /
// now / rootDir — no test here ever touches the real ~/.polo-ai or the
// production share service.

const TOKEN = 'write-token-do-not-log-7f3a9'

function makeRecord(overrides: Partial<PendingShareRevokeRecord> = {}): PendingShareRevokeRecord {
  return {
    v: 1,
    shareId: 'share-abc123',
    writeToken: TOKEN,
    enqueuedAt: 1_000_000,
    attempts: 0,
    unauthorized: 0,
    nextAttemptAt: 1_000_000,
    lastStatus: null,
    ...overrides,
  }
}

interface LogCall { level: string; args: unknown[] }

describe('pending-share-revokes', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pending-share-revokes-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  // -------------------------------------------------------------- 存储

  it('记录写入 0600 文件、目录 0700，字段与格式约定一致', async () => {
    // IO 函数的 root 即 pending-share-revokes 目录本身；用临时目录下的子路径
    // 让模块自己创建目录，才能断言它建出的是 0700。
    const revokeRoot = join(root, PENDING_SHARE_REVOKES_DIR_NAME)
    await writePendingShareRevokeRecord(revokeRoot, makeRecord({ enqueuedAt: 42, nextAttemptAt: 42 }))

    const file = pendingShareRevokeFilePath(revokeRoot, 'share-abc123')
    const fileMode = statSync(file).mode & 0o777
    expect(fileMode).toBe(0o600)
    const dirMode = statSync(revokeRoot).mode & 0o777
    expect(dirMode).toBe(0o700)

    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    expect(Object.keys(raw).sort()).toEqual([
      'attempts',
      'enqueuedAt',
      'lastStatus',
      'nextAttemptAt',
      'shareId',
      'unauthorized',
      'v',
      'writeToken',
    ])
    expect(raw.v).toBe(1)
    expect(raw.shareId).toBe('share-abc123')
    expect(raw.writeToken).toBe(TOKEN)
    expect(raw.enqueuedAt).toBe(42)
    expect(raw.attempts).toBe(0)
    expect(raw.unauthorized).toBe(0)
    expect(raw.nextAttemptAt).toBe(42)
    expect(raw.lastStatus).toBeNull()

    const loaded = await readPendingShareRevokeRecord(revokeRoot, 'share-abc123')
    expect(loaded).toEqual(makeRecord({ enqueuedAt: 42, nextAttemptAt: 42 }))
  })

  it('204 与 404 都终结：记录删除', async () => {
    for (const status of [204, 404]) {
      rmSync(root, { recursive: true, force: true })
      mkdirSync(root, { recursive: true })
      await writePendingShareRevokeRecord(root, makeRecord())
      const calls: Array<{ shareId: string; token: string | null }> = []
      const queue = new PendingShareRevokeQueue({
        rootDir: root,
        viewerUrl: 'http://127.0.0.1:8787',
        fetch: (async (input: any, init?: any) => {
          calls.push({ shareId: String(input).split('/').pop()!, token: init?.headers?.['X-Polo-Share-Token'] ?? null })
          return new Response(null, { status })
        }),
        now: () => 1_000_000,
        log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      })
      await queue.flushOnce()
      expect(calls.length).toBe(1)
      expect(calls[0]?.token).toBe(TOKEN)
      expect(await readPendingShareRevokeRecord(root, 'share-abc123')).toBeNull()
      expect(isTerminalRevokeStatus(status)).toBe(true)
    }
  })

  it('503 / 429 / 抛错 / 超时保留记录并退避：30s、60s、…、上限 5 分钟', async () => {
    // 503：首次失败 → 保留，nextAttemptAt = now + 30s
    {
      await writePendingShareRevokeRecord(root, makeRecord())
      const queue = new PendingShareRevokeQueue({
        rootDir: root,
        viewerUrl: 'http://127.0.0.1:8787',
        fetch: (async () => new Response(null, { status: 503 })) ,
        now: () => 1_000_000,
        log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      })
      await queue.flushOnce()
      const kept = await readPendingShareRevokeRecord(root, 'share-abc123')
      expect(kept?.attempts).toBe(1)
      expect(kept?.lastStatus).toBe(503)
      expect(kept?.nextAttemptAt).toBe(1_000_000 + RETRY_BACKOFF_BASE_MS)
    }
    // 429：保留
    {
      await writePendingShareRevokeRecord(root, makeRecord())
      const queue = new PendingShareRevokeQueue({
        rootDir: root,
        viewerUrl: 'http://127.0.0.1:8787',
        fetch: (async () => new Response(null, { status: 429 })) ,
        now: () => 1_000_000,
        log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      })
      await queue.flushOnce()
      expect(await readPendingShareRevokeRecord(root, 'share-abc123')).not.toBeNull()
    }
    // fetch 抛错（断网）：保留，lastStatus 仍为 null
    {
      await writePendingShareRevokeRecord(root, makeRecord())
      const queue = new PendingShareRevokeQueue({
        rootDir: root,
        viewerUrl: 'http://127.0.0.1:8787',
        fetch: (async () => {
          throw new Error('network down')
        }),
        now: () => 1_000_000,
        log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      })
      await queue.flushOnce()
      const kept = await readPendingShareRevokeRecord(root, 'share-abc123')
      expect(kept?.attempts).toBe(1)
      expect(kept?.lastStatus).toBeNull()
      expect(kept?.nextAttemptAt).toBe(1_000_000 + RETRY_BACKOFF_BASE_MS)
    }
    // 超时：注入 20ms 超时，fetch 尊重 signal → 保留
    {
      await writePendingShareRevokeRecord(root, makeRecord())
      const queue = new PendingShareRevokeQueue({
        rootDir: root,
        viewerUrl: 'http://127.0.0.1:8787',
        timeoutMs: 20,
        fetch: ((_input: any, init?: any) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
          })) ,
        now: () => 1_000_000,
        log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      })
      await queue.flushOnce()
      const kept = await readPendingShareRevokeRecord(root, 'share-abc123')
      expect(kept?.attempts).toBe(1)
      expect(kept?.nextAttemptAt).toBe(1_000_000 + RETRY_BACKOFF_BASE_MS)
    }
    // 退避序列（直接断言纯函数 + 行为各取一点）
    expect(backoffDelayForAttempts(1)).toBe(30_000)
    expect(backoffDelayForAttempts(2)).toBe(60_000)
    expect(backoffDelayForAttempts(3)).toBe(120_000)
    expect(backoffDelayForAttempts(4)).toBe(240_000)
    expect(backoffDelayForAttempts(5)).toBe(RETRY_BACKOFF_MAX_MS)
    expect(backoffDelayForAttempts(99)).toBe(RETRY_BACKOFF_MAX_MS)
    // 行为：attempts=1 的记录再失败 → nextAttemptAt = now + 60s
    await writePendingShareRevokeRecord(root, makeRecord({ attempts: 1 }))
    const queue = new PendingShareRevokeQueue({
      rootDir: root,
      viewerUrl: 'http://127.0.0.1:8787',
      fetch: (async () => new Response(null, { status: 503 })) ,
      now: () => 1_000_000,
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    })
    await queue.flushOnce()
    const kept = await readPendingShareRevokeRecord(root, 'share-abc123')
    expect(kept?.nextAttemptAt).toBe(1_000_000 + 60_000)
  })

  it('未到 nextAttemptAt 不发请求', async () => {
    await writePendingShareRevokeRecord(root, makeRecord({ nextAttemptAt: 1_060_000 }))
    let fetchCalls = 0
    const queue = new PendingShareRevokeQueue({
      rootDir: root,
      viewerUrl: 'http://127.0.0.1:8787',
      fetch: (async () => {
        fetchCalls++
        return new Response(null, { status: 204 })
      }),
      now: () => 1_000_000,
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    })
    await queue.flushOnce()
    expect(fetchCalls).toBe(0)
    expect(await readPendingShareRevokeRecord(root, 'share-abc123')).not.toBeNull()
  })

  it('401 连续三次删记录并打 error；非 401 失败重置连续计数', async () => {
    // 第三次 401 终结
    {
      await writePendingShareRevokeRecord(root, makeRecord({ unauthorized: MAX_UNAUTHORIZED_ATTEMPTS - 1 }))
      const logs: LogCall[] = []
      const queue = new PendingShareRevokeQueue({
        rootDir: root,
        viewerUrl: 'http://127.0.0.1:8787',
        fetch: (async () => new Response(null, { status: 401 })) ,
        now: () => 1_000_000,
        log: {
          info: (...args: unknown[]) => logs.push({ level: 'info', args }),
          warn: (...args: unknown[]) => logs.push({ level: 'warn', args }),
          error: (...args: unknown[]) => logs.push({ level: 'error', args }),
          debug: (...args: unknown[]) => logs.push({ level: 'debug', args }),
        },
      })
      await queue.flushOnce()
      expect(await readPendingShareRevokeRecord(root, 'share-abc123')).toBeNull()
      expect(logs.some((l) => l.level === 'error')).toBe(true)
    }
    // 401 两次 + 503 重置 + 再 401 两次 → 仍未终结（每次 flush 前推时钟越过退避到期）
    {
      await writePendingShareRevokeRecord(root, makeRecord({ unauthorized: 0, attempts: 0 }))
      let status = 401
      let nowMs = 2_000_000
      const queue = new PendingShareRevokeQueue({
        rootDir: root,
        viewerUrl: 'http://127.0.0.1:8787',
        fetch: (async () => new Response(null, { status })) ,
        now: () => nowMs,
        log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      })
      const advancePastBackoff = () => {
        nowMs += RETRY_BACKOFF_MAX_MS + 1
      }
      advancePastBackoff()
      await queue.flushOnce() // 401 #1
      advancePastBackoff()
      await queue.flushOnce() // 401 #2
      let kept = await readPendingShareRevokeRecord(root, 'share-abc123')
      expect(kept?.unauthorized).toBe(2)
      status = 503
      advancePastBackoff()
      await queue.flushOnce() // 重置连续计数
      kept = await readPendingShareRevokeRecord(root, 'share-abc123')
      expect(kept).not.toBeNull()
      expect(kept?.unauthorized).toBe(0)
      status = 401
      advancePastBackoff()
      await queue.flushOnce()
      advancePastBackoff()
      await queue.flushOnce()
      kept = await readPendingShareRevokeRecord(root, 'share-abc123')
      expect(kept?.unauthorized).toBe(2)
    }
  })

  it('入队超过 90 天删记录并打 info，不发请求', async () => {
    const nowMs = 1_000_000
    await writePendingShareRevokeRecord(root, makeRecord({ enqueuedAt: nowMs - PENDING_SHARE_REVOKE_MAX_AGE_MS - 1 }))
    let fetchCalls = 0
    const logs: LogCall[] = []
    const queue = new PendingShareRevokeQueue({
      rootDir: root,
      viewerUrl: 'http://127.0.0.1:8787',
      fetch: (async () => {
        fetchCalls++
        return new Response(null, { status: 204 })
      }),
      now: () => nowMs,
      log: {
        info: (...args: unknown[]) => logs.push({ level: 'info', args }),
        warn: (...args: unknown[]) => logs.push({ level: 'warn', args }),
        error: (...args: unknown[]) => logs.push({ level: 'error', args }),
        debug: (...args: unknown[]) => logs.push({ level: 'debug', args }),
      },
    })
    await queue.flushOnce()
    expect(fetchCalls).toBe(0)
    expect(await readPendingShareRevokeRecord(root, 'share-abc123')).toBeNull()
    expect(logs.some((l) => l.level === 'info')).toBe(true)
  })

  it('日志只含 shareId 与状态码，绝不含写令牌', async () => {
    await writePendingShareRevokeRecord(root, makeRecord())
    const logs: LogCall[] = []
    let status = 503
    let nowMs = 3_000_000
    const queue = new PendingShareRevokeQueue({
      rootDir: root,
      viewerUrl: 'http://127.0.0.1:8787',
      fetch: (async () => new Response(null, { status })) ,
      now: () => nowMs,
      log: {
        info: (...args: unknown[]) => logs.push({ level: 'info', args }),
        warn: (...args: unknown[]) => logs.push({ level: 'warn', args }),
        error: (...args: unknown[]) => logs.push({ level: 'error', args }),
        debug: (...args: unknown[]) => logs.push({ level: 'debug', args }),
      },
    })
    status = 503
    await queue.flushOnce()
    status = 429
    nowMs += RETRY_BACKOFF_MAX_MS + 1
    await queue.flushOnce()
    status = 503
    nowMs += RETRY_BACKOFF_MAX_MS + 1
    await queue.flushOnce()
    status = 204
    nowMs += RETRY_BACKOFF_MAX_MS + 1
    await queue.flushOnce()

    const serialized = logs.map((l) => `${l.level}: ${l.args.map((a) => String(a)).join(' ')}`).join('\n')
    expect(serialized).not.toContain(TOKEN)
    expect(serialized).not.toContain('write-token')
    expect(serialized).toContain('share-abc123')
  })

  it('单飞：并发的 flushOnce 只产生一次请求', async () => {
    await writePendingShareRevokeRecord(root, makeRecord())
    let fetchCalls = 0
    let releaseFetch: (() => void) | null = null
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve
    })
    const queue = new PendingShareRevokeQueue({
      rootDir: root,
      viewerUrl: 'http://127.0.0.1:8787',
      fetch: (async () => {
        fetchCalls++
        await gate
        return new Response(null, { status: 204 })
      }),
      now: () => 1_000_000,
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    })
    const first = queue.flushOnce()
    await new Promise((r) => setTimeout(r, 20))
    const second = queue.flushOnce()
    releaseFetch!()
    await Promise.all([first, second])
    await new Promise((r) => setTimeout(r, 20))
    expect(fetchCalls).toBe(1)
    expect(await readPendingShareRevokeRecord(root, 'share-abc123')).toBeNull()
  })

  it('start() 启动冲刷到期的记录；stop() 后不再触发', async () => {
    await writePendingShareRevokeRecord(root, makeRecord())
    let fetchCalls = 0
    const queue = new PendingShareRevokeQueue({
      rootDir: root,
      viewerUrl: 'http://127.0.0.1:8787',
      fetch: (async () => {
        fetchCalls++
        return new Response(null, { status: 204 })
      }),
      now: () => 1_000_000,
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    })
    queue.start()
    const deadline = Date.now() + 5000
    while (fetchCalls === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
    queue.stop()
    expect(fetchCalls).toBe(1)
    expect(await readPendingShareRevokeRecord(root, 'share-abc123')).toBeNull()
  })

  it('attemptDirectRevoke 发一次 DELETE 并返回状态码，不改动记录', async () => {
    await writePendingShareRevokeRecord(root, makeRecord())
    const calls: Array<{ shareId: string; token: string | null }> = []
    const queue = new PendingShareRevokeQueue({
      rootDir: root,
      viewerUrl: 'http://127.0.0.1:8787',
      fetch: (async (input: any, init?: any) => {
        calls.push({ shareId: String(input).split('/').pop()!, token: init?.headers?.['X-Polo-Share-Token'] ?? null })
        return new Response(null, { status: 204 })
      }),
      now: () => 1_000_000,
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    })
    const result = await queue.attemptDirectRevoke('share-abc123', TOKEN)
    expect(result.status).toBe(204)
    expect(calls.length).toBe(1)
    expect(calls[0]?.token).toBe(TOKEN)
    // 不改动记录：仍在原处
    expect(await readPendingShareRevokeRecord(root, 'share-abc123')).not.toBeNull()
  })
})
