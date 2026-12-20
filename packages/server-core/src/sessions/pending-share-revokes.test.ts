import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import {
  MAX_UNAUTHORIZED_ATTEMPTS,
  PENDING_SHARE_REVOKE_MAX_AGE_MS,
  PENDING_SHARE_REVOKES_DIR_NAME,
  PendingShareRevokeQueue,
  RETRY_BACKOFF_BASE_MS,
  RETRY_BACKOFF_MAX_MS,
  backoffDelayForAttempts,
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

const SILENT_LOG = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }

function captureLog(): { calls: LogCall[]; log: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void; error: (...args: unknown[]) => void; debug: (...args: unknown[]) => void } } {
  const calls: LogCall[] = []
  return {
    calls,
    log: {
      info: (...args: unknown[]) => calls.push({ level: 'info', args }),
      warn: (...args: unknown[]) => calls.push({ level: 'warn', args }),
      error: (...args: unknown[]) => calls.push({ level: 'error', args }),
      debug: (...args: unknown[]) => calls.push({ level: 'debug', args }),
    },
  }
}

function serializeLog(calls: LogCall[]): string {
  return calls.map((l) => `${l.level}: ${l.args.map((a) => String(a)).join(' ')}`).join('\n')
}

async function waitForCondition(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error('waitForCondition timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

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

  it('204 直接终结；404 需 GET 读回确认也 404 才终结', async () => {
    for (const status of [204, 404]) {
      rmSync(root, { recursive: true, force: true })
      mkdirSync(root, { recursive: true })
      await writePendingShareRevokeRecord(root, makeRecord())
      const calls: Array<{ method: string; shareId: string; token: string | null }> = []
      const queue = new PendingShareRevokeQueue({
        rootDir: root,
        viewerUrl: 'http://127.0.0.1:8787',
        fetch: (async (input: any, init?: any) => {
          calls.push({ method: String(init?.method ?? 'GET'), shareId: String(input).split('/').pop()!, token: init?.headers?.['X-Polo-Share-Token'] ?? null })
          return new Response(null, { status })
        }),
        now: () => 1_000_000,
        log: SILENT_LOG,
      })
      await queue.flushOnce()
      if (status === 204) {
        expect(calls.length).toBe(1)
        expect(calls[0]?.method).toBe('DELETE')
      } else {
        // DELETE 404 之后必须再发一次 GET 确认，GET 也 404 才终结
        expect(calls.map((c) => c.method)).toEqual(['DELETE', 'GET'])
        expect(calls[1]?.token).toBeNull()
      }
      expect(calls[0]?.token).toBe(TOKEN)
      expect(await readPendingShareRevokeRecord(root, 'share-abc123')).toBeNull()
    }
  })

  it('404 残余风险：GET 读回 200（分享仍在服务）或 GET 失败都保留记录重试，warn 带读回状态码', async () => {
    // 场景 1：DELETE 404 + GET 200 → 保留（网关谎报 404）
    {
      await writePendingShareRevokeRecord(root, makeRecord())
      const methods: string[] = []
      const { calls, log } = captureLog()
      const queue = new PendingShareRevokeQueue({
        rootDir: root,
        viewerUrl: 'http://127.0.0.1:8787',
        fetch: (async (_input: any, init?: any) => {
          const method = String(init?.method ?? 'GET')
          methods.push(method)
          if (method === 'DELETE') return new Response(null, { status: 404 })
          return new Response(null, { status: 200 })
        }),
        now: () => 1_000_000,
        log,
      })
      await queue.flushOnce()
      expect(methods).toEqual(['DELETE', 'GET'])
      const kept = await readPendingShareRevokeRecord(root, 'share-abc123')
      expect(kept).not.toBeNull()
      expect(kept?.attempts).toBe(1)
      expect(kept?.lastStatus).toBe(404)
      // 未确认的 404 日志带上读回状态码
      expect(serializeLog(calls.filter((l) => l.level === 'warn'))).toContain('(read-back 200)')
    }
    // 场景 2：DELETE 404 + GET 抛错（读回失败）→ 保留，下一轮再判
    {
      await writePendingShareRevokeRecord(root, makeRecord())
      const { calls, log } = captureLog()
      const queue = new PendingShareRevokeQueue({
        rootDir: root,
        viewerUrl: 'http://127.0.0.1:8787',
        fetch: (async (_input: any, init?: any) => {
          if (String(init?.method ?? 'GET') === 'DELETE') return new Response(null, { status: 404 })
          throw new Error('read-back down')
        }),
        now: () => 1_000_000,
        log,
      })
      await queue.flushOnce()
      const kept = await readPendingShareRevokeRecord(root, 'share-abc123')
      expect(kept).not.toBeNull()
      expect(kept?.attempts).toBe(1)
      expect(serializeLog(calls.filter((l) => l.level === 'warn'))).toContain('(read-back failed)')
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

  it('attemptDirectRevoke 与队列共用同一轮判定：2xx/确认 404 settled，未确认 404 与读回失败不 settled，不改动记录', async () => {
    for (const scenario of [
      { name: 'DELETE 204 → settled', deleteStatus: 204, getStatus: 200, settled: true, expectedStatus: 204, expectedCalls: 1 },
      { name: 'DELETE 404 + GET 404 → settled', deleteStatus: 404, getStatus: 404, settled: true, expectedStatus: 404, expectedCalls: 2 },
      { name: 'DELETE 404 + GET 200 → 未 settled', deleteStatus: 404, getStatus: 200, settled: false, expectedStatus: 404, expectedCalls: 2 },
      { name: 'DELETE 404 + GET 抛错 → 未 settled', deleteStatus: 404, getStatus: null, settled: false, expectedStatus: 404, expectedCalls: 2 },
    ] as const) {
      await writePendingShareRevokeRecord(root, makeRecord())
      const methods: string[] = []
      const queue = new PendingShareRevokeQueue({
        rootDir: root,
        viewerUrl: 'http://127.0.0.1:8787',
        fetch: (async (_input: any, init?: any) => {
          const method = String(init?.method ?? 'GET')
          methods.push(method)
          if (method === 'DELETE') return new Response(null, { status: scenario.deleteStatus })
          if (scenario.getStatus === null) throw new Error('read-back down')
          return new Response(null, { status: scenario.getStatus })
        }),
        now: () => 1_000_000,
        log: SILENT_LOG,
      })
      const result = await queue.attemptDirectRevoke('share-abc123', TOKEN)
      expect(result.settled).toBe(scenario.settled)
      expect(result.status).toBe(scenario.expectedStatus)
      expect(methods.length).toBe(scenario.expectedCalls)
      // 不改动记录：仍在原处（直接撤销不读写记录）
      expect(await readPendingShareRevokeRecord(root, 'share-abc123')).not.toBeNull()
    }
  })

  // ---------------------------------------------------------- 日志纪律

  it('连续两次相同的网络错误只出 1 条 warn（首次失败用 attempts 判定，不再依赖 lastStatus）', async () => {
    await writePendingShareRevokeRecord(root, makeRecord())
    const { calls, log } = captureLog()
    let nowMs = 1_000_000
    const queue = new PendingShareRevokeQueue({
      rootDir: root,
      viewerUrl: 'http://127.0.0.1:8787',
      fetch: (async () => {
        throw new Error('network down')
      }),
      now: () => nowMs,
      log,
    })
    await queue.flushOnce() // 第一次网络错误：warn
    nowMs += RETRY_BACKOFF_MAX_MS + 1
    await queue.flushOnce() // 第二次相同网络错误：只能 debug
    const warns = calls.filter((l) => l.level === 'warn')
    expect(warns.length).toBe(1)
    expect(calls.some((l) => l.level === 'debug')).toBe(true)
    const kept = await readPendingShareRevokeRecord(root, 'share-abc123')
    expect(kept?.attempts).toBe(2)
    expect(kept?.lastStatus).toBeNull()
  })

  it('损坏或未知版本的记录文件：warn 只含 shareId、不含文件内容，且进程内同一 shareId 只 warn 一次', async () => {
    await writeFileSync(pendingShareRevokeFilePath(root, 'share-bad00001'), JSON.stringify({ v: 2, shareId: 'share-bad00001', writeToken: TOKEN }), 'utf8')
    const { calls, log } = captureLog()
    const queue = new PendingShareRevokeQueue({
      rootDir: root,
      viewerUrl: 'http://127.0.0.1:8787',
      fetch: (async () => new Response(null, { status: 204 })),
      now: () => 1_000_000,
      log,
    })
    await queue.flushOnce()
    await queue.flushOnce() // 第二个重试周期：同一 shareId 不得重复 warn
    const serialized = serializeLog(calls)
    const warns = calls.filter((l) => l.level === 'warn')
    expect(warns.length).toBe(1)
    expect(serialized).toContain('share-bad00001')
    expect(serialized).not.toContain(TOKEN)
    expect(serialized).not.toContain('"v"')
  })

  // ---------------------------------------------------------- 原子写

  it('并发两次 enqueue 同一 shareId 不相撞，写完无 .tmp 残留', async () => {
    const revokeRoot = join(root, PENDING_SHARE_REVOKES_DIR_NAME)
    const queue = new PendingShareRevokeQueue({
      rootDir: revokeRoot,
      viewerUrl: 'http://127.0.0.1:8787',
      fetch: (async () => new Response(null, { status: 204 })),
      now: () => 1_000_000,
      log: SILENT_LOG,
    })
    await Promise.all([
      queue.enqueue({ shareId: 'share-abc123', writeToken: 'tok-1' }),
      queue.enqueue({ shareId: 'share-abc123', writeToken: 'tok-2' }),
      writePendingShareRevokeRecord(revokeRoot, makeRecord({ enqueuedAt: 5, nextAttemptAt: 5 })),
    ])
    // rename 是 last-wins：三个并发写者必有一个胜出，文件内容必是三者之一的完整记录
    const loaded = await readPendingShareRevokeRecord(revokeRoot, 'share-abc123')
    expect(loaded !== null && ['tok-1', 'tok-2', TOKEN].includes(loaded.writeToken ?? '')).toBe(true)
    const names = await readdir(revokeRoot)
    expect(names.filter((n) => n.endsWith('.tmp'))).toEqual([])
  })

  it('预先存在但权限过宽的目录会被收紧到 0700', async () => {
    if (process.platform === 'win32') return
    const revokeRoot = join(root, PENDING_SHARE_REVOKES_DIR_NAME)
    mkdirSync(revokeRoot, { recursive: true, mode: 0o777 })
    await writePendingShareRevokeRecord(revokeRoot, makeRecord())
    expect(statSync(revokeRoot).mode & 0o777).toBe(0o700)
    expect(statSync(pendingShareRevokeFilePath(revokeRoot, 'share-abc123')).mode & 0o777).toBe(0o600)
  })

  it('写失败（rename 目标是目录）不留下临时文件', async () => {
    // 占住最终路径：rename 会失败，写路径必须清掉自己的临时文件
    mkdirSync(join(root, 'share-abc123.json'))
    await expect(writePendingShareRevokeRecord(root, makeRecord())).rejects.toThrow()
    const names = await readdir(root)
    expect(names.filter((n) => n.endsWith('.tmp'))).toEqual([])
    expect(names).toContain('share-abc123.json')
  })

  it('终态删除记录时顺带清理 `<shareId>.*.tmp` 残留：旧残留（>60s）清掉，在途新文件不动', async () => {
    await writePendingShareRevokeRecord(root, makeRecord())
    // 旧残留（崩溃遗留，mtime 回拨 120s）：含令牌，终态时必须清掉
    const oldResidue = join(root, `share-abc123.json.${process.pid}.deadbeef.tmp`)
    writeFileSync(oldResidue, JSON.stringify(makeRecord()), 'utf8')
    utimesSync(oldResidue, new Date(Date.now() - 120_000), new Date(Date.now() - 120_000))
    // 新残留：可能属于同一 shareId 的并发在途写者，终态清理不得碰它
    const freshResidue = join(root, `share-abc123.json.${process.pid}.cafebabe.tmp`)
    writeFileSync(freshResidue, JSON.stringify(makeRecord()), 'utf8')
    const queue = new PendingShareRevokeQueue({
      rootDir: root,
      viewerUrl: 'http://127.0.0.1:8787',
      fetch: (async () => new Response(null, { status: 204 })),
      now: () => 1_000_000,
      log: SILENT_LOG,
    })
    await queue.flushOnce()
    expect(await readPendingShareRevokeRecord(root, 'share-abc123')).toBeNull()
    const names = await readdir(root)
    expect(names).not.toContain(basename(oldResidue))
    expect(names).toContain(basename(freshResidue))
  })

  // ---------------------------------------------------------- 定时器链与单飞

  it('定时器链（注入时钟）：到期后由重挂的定时器唤醒冲刷', async () => {
    // 注入时钟与真实时间同步流逝。手动置 started（等价 start() 但不触发启动
    // 冲刷），记录是在 flushOnce 之前就位但未到期的——本轮跳过并按剩余延迟
    // 重挂定时器，唤醒只能来自重挂的定时器：armTimer 若是空函数，fetch 永远
    // 不会发生，本用例必然超时（复检项 2：旧写法经 start() 先冲刷掉了记录，
    // 换成空 armTimer 也能过）。
    const base = 1_000_000
    const t0 = Date.now()
    let fetchCalls = 0
    const queue = new PendingShareRevokeQueue({
      rootDir: root,
      viewerUrl: 'http://127.0.0.1:8787',
      fetch: (async () => {
        fetchCalls++
        return new Response(null, { status: 204 })
      }),
      now: () => base + (Date.now() - t0),
      log: SILENT_LOG,
    })
    ;(queue as unknown as { started: boolean }).started = true
    await writePendingShareRevokeRecord(root, makeRecord({ nextAttemptAt: base + 40 }))
    await queue.flushOnce() // 未到期 → 跳过；finally 里按剩余延迟重挂定时器
    expect(fetchCalls).toBe(0)
    await waitForCondition(() => fetchCalls >= 1)
    queue.stop()
    expect(fetchCalls).toBe(1)
    const deadline = Date.now() + 2000
    while ((await readPendingShareRevokeRecord(root, 'share-abc123')) !== null) {
      if (Date.now() > deadline) throw new Error('record was not settled after timer-driven flush')
      await new Promise((r) => setTimeout(r, 10))
    }
  })

  it('定时器链（注入时钟）：失败后定时器仍重挂，重试由重挂的定时器完成', async () => {
    // 时钟随 fetch 调用次数推进：第 1 次尝试失败（503）后，退避 30s 的逻辑时间
    // 已被时钟越过，队列必须靠「失败后重挂的定时器」自己完成第 2 次尝试。
    await writePendingShareRevokeRecord(root, makeRecord({ nextAttemptAt: 1_000_040 }))
    let nowMs = 1_000_000
    let fetchCalls = 0
    const statuses: number[] = []
    const queue = new PendingShareRevokeQueue({
      rootDir: root,
      viewerUrl: 'http://127.0.0.1:8787',
      fetch: (async () => {
        fetchCalls++
        statuses.push(fetchCalls >= 2 ? 204 : 503)
        nowMs += 31_000 // 逻辑时钟推进到下次到期之后
        return new Response(null, { status: fetchCalls >= 2 ? 204 : 503 })
      }),
      now: () => nowMs,
      log: SILENT_LOG,
    })
    queue.start()
    await waitForCondition(() => fetchCalls >= 2)
    queue.stop()
    const deadline = Date.now() + 2000
    while ((await readPendingShareRevokeRecord(root, 'share-abc123')) !== null) {
      if (Date.now() > deadline) throw new Error('record was not settled after re-armed timer flush')
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(statuses).toEqual([503, 204])
    expect(fetchCalls).toBe(2)
  })

  it('start() 启动冲刷 ignoreDueTime：未到 nextAttemptAt 的记录也会被重发', async () => {
    await writePendingShareRevokeRecord(root, makeRecord({ nextAttemptAt: 99_000_000 }))
    let fetchCalls = 0
    const queue = new PendingShareRevokeQueue({
      rootDir: root,
      viewerUrl: 'http://127.0.0.1:8787',
      fetch: (async () => {
        fetchCalls++
        return new Response(null, { status: 204 })
      }),
      now: () => 1_000_000,
      log: SILENT_LOG,
    })
    queue.start()
    await waitForCondition(() => fetchCalls > 0)
    queue.stop()
    expect(fetchCalls).toBe(1)
    expect(await readPendingShareRevokeRecord(root, 'share-abc123')).toBeNull()
  })

  it('单条记录 I/O 抛错：只打一条含 shareId 的 warn，其余记录仍被处理，定时器仍重挂', async () => {
    await writePendingShareRevokeRecord(root, makeRecord({ shareId: 'share-broken01', nextAttemptAt: 1_000_000 }))
    await writePendingShareRevokeRecord(root, makeRecord({ shareId: 'share-healthy2', nextAttemptAt: 1_000_000 }))
    const { calls, log } = captureLog()
    const fetched: string[] = []
    const queue = new PendingShareRevokeQueue({
      rootDir: root,
      viewerUrl: 'http://127.0.0.1:8787',
      fetch: (async (input: any) => {
        fetched.push(String(input).split('/').pop()!)
        return new Response(null, { status: 204 })
      }),
      now: () => 1_000_000,
      log,
    })
    // 故障注入：share-broken01 的后处理 I/O 抛错（如目录只读、EPERM/EBUSY）
    ;(queue as unknown as { attemptRecord: (record: PendingShareRevokeRecord) => Promise<void> }).attemptRecord = async (record) => {
      if (record.shareId === 'share-broken01') throw new Error('EBUSY: resource busy')
      await Object.getPrototypeOf(queue).attemptRecord.call(queue, record)
    }
    queue.start()
    await waitForCondition(() => fetched.includes('share-healthy2'))
    // 健康的记录被处理完
    expect(await readPendingShareRevokeRecord(root, 'share-healthy2')).toBeNull()
    // 出错的记录保留待重试
    expect(await readPendingShareRevokeRecord(root, 'share-broken01')).not.toBeNull()
    // 只有一条 warn，只含 shareId 与错误信息
    const warns = calls.filter((l) => l.level === 'warn')
    expect(warns.length).toBe(1)
    const warnText = serializeLog(warns)
    expect(warnText).toContain('share-broken01')
    expect(warnText).toContain('EBUSY')
    // 定时器仍重挂（出错轮的重挂带退避下限）
    const queueState = queue as unknown as { timer: unknown; lastPassErrored: boolean }
    expect(queueState.timer).not.toBeNull()
    expect(queueState.lastPassErrored).toBe(true)
    queue.stop()
  })

  it('单飞期间到来的冲刷请求不丢：累积 shareIds 与 ignoreDueTime，当前轮结束后补跑', async () => {
    await writePendingShareRevokeRecord(root, makeRecord({ shareId: 'share-dueaa01', nextAttemptAt: 1_000_000 }))
    await writePendingShareRevokeRecord(root, makeRecord({ shareId: 'share-future02', nextAttemptAt: 9_000_000 }))
    const fetched: string[] = []
    let releaseFetch: (() => void) | null = null
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve
    })
    const queue = new PendingShareRevokeQueue({
      rootDir: root,
      viewerUrl: 'http://127.0.0.1:8787',
      fetch: (async (input: any) => {
        const shareId = String(input).split('/').pop()!
        fetched.push(shareId)
        if (shareId === 'share-dueaa01') await gate
        return new Response(null, { status: 204 })
      }),
      now: () => 1_000_000,
      log: SILENT_LOG,
    })
    const first = queue.flushOnce()
    await new Promise((r) => setTimeout(r, 30)) // 第一轮卡在 share-dueaa01 的 fetch 上
    // 单飞期间到来：带 ignoreDueTime + 指定未到期的 share-future02
    const second = queue.flushOnce({ shareIds: ['share-future02'], ignoreDueTime: true })
    releaseFetch!()
    await Promise.all([first, second])
    await waitForCondition(() => fetched.includes('share-future02'))
    expect(fetched).toEqual(['share-dueaa01', 'share-future02'])
    expect(await readPendingShareRevokeRecord(root, 'share-dueaa01')).toBeNull()
    expect(await readPendingShareRevokeRecord(root, 'share-future02')).toBeNull()
  })

  // 单飞合并（复检项 3）：任一侧是全量/启动请求，合并结果必须是全量（并带上
  // ignoreDueTime），不能被另一侧的定向范围降级。三种到达顺序各验一条。
  function makeGatedQueue(log: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void; error: (...args: unknown[]) => void; debug: (...args: unknown[]) => void }, gateShareId: string, gate: Promise<void>) {
    const fetched: string[] = []
    const queue = new PendingShareRevokeQueue({
      rootDir: root,
      viewerUrl: 'http://127.0.0.1:8787',
      fetch: (async (input: any) => {
        const shareId = String(input).split('/').pop()!
        fetched.push(shareId)
        if (shareId === gateShareId) await gate
        return new Response(null, { status: 204 })
      }),
      now: () => 1_000_000,
      log,
    })
    return { queue, fetched }
  }

  it('单飞合并顺序一（定向在前、启动全量在后）：合并保持全量 + ignoreDueTime，未到期记录也被补跑', async () => {
    await writePendingShareRevokeRecord(root, makeRecord({ shareId: 'share-dueaa01', nextAttemptAt: 1_000_000 }))
    await writePendingShareRevokeRecord(root, makeRecord({ shareId: 'share-futbbb02', nextAttemptAt: 9_000_000 }))
    let releaseFetch: (() => void) | null = null
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve
    })
    const { queue, fetched } = makeGatedQueue(SILENT_LOG, 'share-dueaa01', gate)
    const first = queue.flushOnce({ shareIds: ['share-dueaa01'], ignoreDueTime: true })
    await new Promise((r) => setTimeout(r, 30))
    const second = queue.flushOnce({ ignoreDueTime: true }) // 全量启动请求
    releaseFetch!()
    await Promise.all([first, second])
    // 若合并被降级成定向 ['share-dueaa01']，已删的 aaa 之外什么都不会补跑，
    // 未到期的 bbb 只有在保持全量 + ignoreDueTime 时才会被重发。
    await waitForCondition(() => fetched.includes('share-futbbb02'))
    expect(fetched).toEqual(['share-dueaa01', 'share-futbbb02'])
    expect(await readPendingShareRevokeRecord(root, 'share-dueaa01')).toBeNull()
    expect(await readPendingShareRevokeRecord(root, 'share-futbbb02')).toBeNull()
  })

  it('单飞合并顺序二（全量在前、定向+ignore 在后）：合并保持全量，两个未到期记录都被补跑', async () => {
    await writePendingShareRevokeRecord(root, makeRecord({ shareId: 'share-dueaa01', nextAttemptAt: 1_000_000 }))
    await writePendingShareRevokeRecord(root, makeRecord({ shareId: 'share-futbbb02', nextAttemptAt: 9_000_000 }))
    await writePendingShareRevokeRecord(root, makeRecord({ shareId: 'share-futccc03', nextAttemptAt: 9_000_000 }))
    let releaseFetch: (() => void) | null = null
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve
    })
    const { queue, fetched } = makeGatedQueue(SILENT_LOG, 'share-dueaa01', gate)
    const first = queue.flushOnce() // 全量、无 ignore：只有到期的 aaa 会被处理（卡在 gate 上）
    await new Promise((r) => setTimeout(r, 30))
    const second = queue.flushOnce({ shareIds: ['share-futbbb02'], ignoreDueTime: true }) // 定向 + ignore
    releaseFetch!()
    await Promise.all([first, second])
    // 合并必须是全量 + ignoreDueTime：bbb、ccc 两个未到期记录都被补跑。
    // 若被降级成定向 ['share-futbbb02']，ccc 不会被发。
    await waitForCondition(() => fetched.includes('share-futccc03'))
    // readdir 顺序不保证字母序，按集合断言
    expect([...fetched].sort()).toEqual(['share-dueaa01', 'share-futbbb02', 'share-futccc03'])
    for (const shareId of ['share-dueaa01', 'share-futbbb02', 'share-futccc03']) {
      expect(await readPendingShareRevokeRecord(root, shareId)).toBeNull()
    }
  })

  it('单飞合并顺序三（定向在前、全量无 ignore 在后）：合并保持全量、不忽略到期时间', async () => {
    await writePendingShareRevokeRecord(root, makeRecord({ shareId: 'share-dueaa01', nextAttemptAt: 1_000_000 }))
    await writePendingShareRevokeRecord(root, makeRecord({ shareId: 'share-futbbb02', nextAttemptAt: 9_000_000 }))
    await writePendingShareRevokeRecord(root, makeRecord({ shareId: 'share-dueccc03', nextAttemptAt: 1_000_000 }))
    let releaseFetch: (() => void) | null = null
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve
    })
    const { queue, fetched } = makeGatedQueue(SILENT_LOG, 'share-dueaa01', gate)
    const first = queue.flushOnce({ shareIds: ['share-dueaa01'] }) // 定向、无 ignore
    await new Promise((r) => setTimeout(r, 30))
    const second = queue.flushOnce() // 全量、无 ignore
    releaseFetch!()
    await Promise.all([first, second])
    // 合并被降级成定向 ['share-dueaa01'] 时，已删的 aaa 之外什么都不会补跑；
    // 正确的全量合并会补跑到期但不在定向列表里的 ccc，而未到期的 bbb 仍跳过。
    await waitForCondition(() => fetched.includes('share-dueccc03'))
    expect(fetched).toEqual(['share-dueaa01', 'share-dueccc03'])
    expect(await readPendingShareRevokeRecord(root, 'share-dueaa01')).toBeNull()
    expect(await readPendingShareRevokeRecord(root, 'share-dueccc03')).toBeNull()
    expect(await readPendingShareRevokeRecord(root, 'share-futbbb02')).not.toBeNull()
  })

  it('目录 fsync 抛错（尽力而为）：enqueue 不拒绝、记录已落盘，warn 只含 shareId；后续冲刷照常终结记录', async () => {
    const { calls, log } = captureLog()
    const queue = new PendingShareRevokeQueue({
      rootDir: root,
      viewerUrl: 'http://127.0.0.1:8787',
      fetch: (async () => new Response(null, { status: 204 })),
      now: () => 1_000_000,
      log,
      write: {
        syncDirectory: async () => {
          throw new Error('EIO: injected directory fsync failure')
        },
      },
    })
    // 修复前：目录 fsync 抛错会 reject enqueue → 不变式 P 视为落盘失败。
    // 修复后：fsync 尽力而为，写入已由 rename 落定，不因它拒绝。
    await expect(queue.enqueue({ shareId: 'share-abc123', writeToken: TOKEN })).resolves.toBeUndefined()
    expect(await readPendingShareRevokeRecord(root, 'share-abc123')).not.toBeNull()
    const warns = calls.filter((l) => l.level === 'warn')
    expect(warns.length).toBe(1)
    const warnText = serializeLog(warns)
    expect(warnText).toContain('share-abc123')
    expect(warnText).toContain('EIO')
    expect(warnText).not.toContain(TOKEN)
    // 记录生命周期照常：冲刷 204 → 终态删除
    await queue.flushOnce()
    expect(await readPendingShareRevokeRecord(root, 'share-abc123')).toBeNull()
  })

  it('定时器延迟封顶 RETRY_BACKOFF_MAX_MS（避免 Node 把超长延迟压成 1ms 造成热循环）', async () => {
    await writePendingShareRevokeRecord(root, makeRecord({ nextAttemptAt: 1_000_000 + 10 * 24 * 60 * 60 * 1000 }))
    const queue = new PendingShareRevokeQueue({
      rootDir: root,
      viewerUrl: 'http://127.0.0.1:8787',
      fetch: (async () => new Response(null, { status: 204 })),
      now: () => 1_000_000,
      log: SILENT_LOG,
    })
    const delay = await (queue as unknown as { nextDueDelayMs(): Promise<number | null> }).nextDueDelayMs()
    expect(delay).toBe(RETRY_BACKOFF_MAX_MS)
  })
})
