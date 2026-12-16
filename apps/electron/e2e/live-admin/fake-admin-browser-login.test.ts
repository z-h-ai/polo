// POO-338：浏览器登录 flow 假端点的形状钉子。E2E 真跑前先在单测里保证
// init/poll/decide 三端点的 wire 形状与真实服务一致（客户端 schema 对
// flowId/pollToken 的 43 位 base64url、authorizeUrl 的 http URL、poll 的
// discriminated union 都有严格校验，形状漂移会让 E2E 在客户端层报错）。
// POO-401：缺省模式即 on（登录卡只剩浏览器路径），lang 契约（zh|en 拼链接、
// 观察端点带 lang）也钉在这里。
// 开关在 fake-admin 模块顶层读取，所以本文件必须单独分进程跑。

process.env.POLO_FAKE_BROWSER_LOGIN = 'on'

import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// 动态 import：fake-admin 在模块顶层读 POLO_FAKE_BROWSER_LOGIN，静态 import
// 会被 hoist 到上面的赋值之前，开关就永远停在 off。
const { startFakeAdminServer } = await import('./fake-admin')

const scratchDir = mkdtempSync(join(tmpdir(), 'polo-fake-admin-browser-login-'))

// 每个用例独立起停：共享一个 handle 会让第一个 close 之后的用例打到已关端口。
async function withServer(run: (origin: string) => Promise<void>): Promise<void> {
  const handle = await startFakeAdminServer({
    stateFile: join(scratchDir, `state-${Math.random().toString(36).slice(2)}.json`),
    logFile: join(scratchDir, `requests-${Math.random().toString(36).slice(2)}.jsonl`),
  })
  try {
    await run(handle.origin)
  } finally {
    await handle.close()
  }
}

function mintFlow(origin: string): Promise<{ flowId: string; pollToken: string; authorizeUrl: string }> {
  return fetch(`${origin}/api/auth/desktop-login/init`, { method: 'POST', body: '{}' })
    .then((response) => response.json() as Promise<{ flowId: string; pollToken: string; authorizeUrl: string }>)
}

function poll(
  origin: string,
  flow: { flowId: string; pollToken: string },
): Promise<Response> {
  return fetch(`${origin}/api/auth/desktop-login/poll`, {
    method: 'POST',
    body: JSON.stringify({ flowId: flow.flowId, pollToken: flow.pollToken }),
  })
}

function decide(origin: string, flow: { flowId: string }, decision: string): Promise<Response> {
  return fetch(`${origin}/api/auth/desktop-login/decide`, {
    method: 'POST',
    body: JSON.stringify({ flowId: flow.flowId, decision }),
  })
}

describe('fake-admin desktop-login endpoints (browser login on)', () => {
  afterEach(() => {
    rmSync(join(scratchDir, 'keep-marker'), { force: true })
  })

  it('exposes browserLoginEnabled on the auth config', async () => {
    await withServer(async (origin) => {
      const response = await fetch(`${origin}/api/auth/config`)
      const body = await response.json() as { browserLoginEnabled?: boolean }
      expect(response.status).toBe(200)
      expect(body.browserLoginEnabled).toBe(true)
    })
  })

  it('mints a flow whose identifiers satisfy the client schema and keeps the loop pending', async () => {
    await withServer(async (origin) => {
      const initResponse = await fetch(`${origin}/api/auth/desktop-login/init`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      expect(initResponse.status).toBe(200)
      const flow = await initResponse.json() as {
        flowId: string
        pollToken: string
        authorizeUrl: string
        pollIntervalMs: number
        expiresAt: string
      }
      // The client schema pins 43-char base64url for both secrets.
      expect(flow.flowId).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(flow.pollToken).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(flow.authorizeUrl).toMatch(/^https?:\/\//)
      expect(flow.pollIntervalMs).toBe(500)
      expect(Number.isFinite(Date.parse(flow.expiresAt))).toBe(true)

      // The authorize page exists for a real browser open.
      const page = await fetch(flow.authorizeUrl)
      expect(page.status).toBe(200)
      expect(await page.text()).toContain('Polo AI')

      const pending = await poll(origin, flow)
      expect(pending.status).toBe(200)
      expect(await pending.json()).toEqual({ status: 'pending', pollIntervalMs: 500 })
    })
  })

  it('answers a wrong poll token with flow_invalid before any decision', async () => {
    await withServer(async (origin) => {
      const flow = await mintFlow(origin)
      const wrongToken = await poll(origin, { flowId: flow.flowId, pollToken: 'x'.repeat(43) })
      expect(wrongToken.status).toBe(403)
      expect(((await wrongToken.json()) as { error: string }).error).toBe('flow_invalid')
    })
  })

  it('returns ready with login tokens after the decide endpoint approves, then consumes the flow', async () => {
    await withServer(async (origin) => {
      const flow = await mintFlow(origin)
      expect((await decide(origin, flow, 'approve')).status).toBe(200)

      const pollResponse = await poll(origin, flow)
      const body = await pollResponse.json() as {
        status: string
        accessToken?: string
        refreshToken?: string
        user?: { id: string }
      }
      expect(pollResponse.status).toBe(200)
      expect(body.status).toBe('ready')
      expect(typeof body.accessToken).toBe('string')
      expect(typeof body.refreshToken).toBe('string')
      expect(body.user).toMatchObject({ id: 'user_fake_acceptance' })

      // The ready receipt consumes the flow: a replay is flow_invalid.
      const replay = await poll(origin, flow)
      expect(replay.status).toBe(403)
    })
  })

  it('serves the denied decision and rejects an unknown decision value', async () => {
    await withServer(async (origin) => {
      const flow = await mintFlow(origin)
      expect((await decide(origin, flow, 'maybe')).status).toBe(400)

      await decide(origin, flow, 'deny')
      const pollResponse = await poll(origin, flow)
      expect(pollResponse.status).toBe(200)
      expect(((await pollResponse.json()) as { status: string }).status).toBe('denied')
    })
  })

  it('answers an unknown flow with flow_invalid', async () => {
    await withServer(async (origin) => {
      const pollResponse = await poll(origin, { flowId: 'z'.repeat(43), pollToken: 'z'.repeat(43) })
      expect(pollResponse.status).toBe(403)
      expect(((await pollResponse.json()) as { error: string }).error).toBe('flow_invalid')
    })
  })

  // POO-401：lang 只认 zh|en，合法时拼进 authorizeUrl 并记到 flow，
  // 观察端点每项带 lang（链接按它核对「语言跟随」）。
  it('carries a legal lang into the authorize URL and the flows observation', async () => {
    await withServer(async (origin) => {
      for (const lang of ['zh', 'en'] as const) {
        const initResponse = await fetch(`${origin}/api/auth/desktop-login/init`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ lang }),
        })
        expect(initResponse.status).toBe(200)
        const flow = await initResponse.json() as { flowId: string; authorizeUrl: string }
        expect(flow.authorizeUrl).toContain(`lang=${lang}`)

        const observation = await fetch(`${origin}/api/auth/desktop-login/flows`)
        const body = await observation.json() as { flows: Array<{ flowId: string; lang: string | null; authorizeUrl: string | null }> }
        const entry = body.flows.find((candidate) => candidate.flowId === flow.flowId)
        expect(entry).toBeTruthy()
        expect(entry!.lang).toBe(lang)
        expect(entry!.authorizeUrl).toBe(flow.authorizeUrl)
      }
    })
  })

  it('rejects a lang outside zh|en with 400 and leaves no flow behind', async () => {
    await withServer(async (origin) => {
      const initResponse = await fetch(`${origin}/api/auth/desktop-login/init`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ lang: 'fr' }),
      })
      expect(initResponse.status).toBe(400)
      expect(((await initResponse.json()) as { error: string }).error).toBe('validation_error')

      const observation = await fetch(`${origin}/api/auth/desktop-login/flows`)
      const body = await observation.json() as { flows: unknown[] }
      expect(body.flows).toEqual([])
    })
  })

  it('omits lang from the URL when the init body carries none', async () => {
    await withServer(async (origin) => {
      const flow = await mintFlow(origin)
      expect(flow.authorizeUrl).not.toContain('lang=')
    })
  })
})
