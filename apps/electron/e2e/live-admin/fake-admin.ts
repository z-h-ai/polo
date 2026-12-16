// 本地假管理服务：账号未建好时验证启动与登录（Plan「各文件的接口」一节）。
// 只绑 127.0.0.1，端口由系统分配；监听后把端口与进程号写进状态文件。
// 请求日志每行记时间、方法、路径、状态码、x-client、有没有带令牌；不记请求体。
// 假账号是测试夹具，固定值，不是真实凭据。

import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { appendFileSync, existsSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export interface FakeAdminOptions {
  stateFile: string
  logFile: string
}

export interface FakeAdminHandle {
  port: number
  origin: string
  pid: number | null
  /** stop 时给 terminateLaunched 用的标记（子进程方式是脚本路径，进程内是 null）。 */
  marker: string | null
  close(): Promise<void>
}

interface FakeAdminState {
  port: number
  pid: number
  origin: string
}

/** 假账号：测试夹具，固定值，不是秘密。 */
const FAKE_IDENTIFIER = 'fake-acceptance'
const FAKE_PASSWORD = 'fake-only-not-a-real-secret'

// 形状符合 packages/shared/src/admin/schemas.ts 的 AdminUserSchema（多余字段会被 strip）。
const FAKE_USER = {
  id: 'user_fake_acceptance',
  username: FAKE_IDENTIFIER,
  displayName: '验收假账号',
  role: 'member',
  groupIds: [],
}

const issuedTokens = new Set<string>()

// POO-338：浏览器登录 flow 的假端点开关。POO-401 起缺省为 on——登录卡只剩
// 浏览器一条路径，既有旅程与四个原生 harness 全靠它；off 显式关闭（config
// 不带 browserLoginEnabled 字段，「部署开关关」契约的端到端面）。
//   on                → 正常流程，等控制端点裁决
//   off               → config 不带 browserLoginEnabled（部署开关关）
//   init-disabled     → init 恒 403 browser_login_disabled
//   init-rate-limited → init 恒 429 rate_limited
const browserLoginMode = (() => {
  const raw = process.env.POLO_FAKE_BROWSER_LOGIN?.trim() ?? ''
  return (['on', 'off', 'init-disabled', 'init-rate-limited'].includes(raw) ? raw : 'on')
})()

interface FakeDesktopFlow {
  flowId: string
  pollToken: string
  decision: 'pending' | 'approve' | 'deny'
  createdAt: number
  /** POO-401：init 请求体带的界面语言（zh|en 才合法），拼进 authorizeUrl。 */
  lang?: 'zh' | 'en'
  /** POO-401：铸造时的授权页链接（观察端点按它核对「链接含 lang」）。 */
  authorizeUrl?: string
}
// 测试夹具，进程内存态；flowId 是公开标识，pollToken 是私密回执凭据。
// POO-401：Map 挂在 startFakeAdminServer 的闭包里（每个实例一份）——同进程
// 起多个假服务（单测 harness）时观察端点才不会看到别的实例的 flow。
let boundOrigin = 'http://127.0.0.1:0'

function logLine(logFile: string, fields: { method: string; path: string; status: number; xClient: string | null; hasToken: boolean }): void {
  const line = `${JSON.stringify({
    at: new Date().toISOString(),
    method: fields.method,
    path: fields.path,
    status: fields.status,
    xClient: fields.xClient,
    hasToken: fields.hasToken,
  })}\n`
  try {
    appendFileSync(logFile, line, { mode: 0o600 })
  } catch { /* 日志失败不影响响应 */ }
}

function errorBody(error: string, message: string): string {
  return JSON.stringify({ error, message, requestId: randomBytes(8).toString('hex') })
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolvePromise) => {
    let data = ''
    request.on('data', (chunk: Buffer) => {
      data += chunk.toString('utf8')
      if (data.length > 1_000_000) request.destroy()
    })
    request.on('end', () => resolvePromise(data))
    request.on('error', () => resolvePromise(data))
  })
}

function sendJson(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
  })
  response.end(body)
}

/** 在当前进程里起假服务（测试与 CLI 入口用）。 */
export function startFakeAdminServer(options: FakeAdminOptions): Promise<FakeAdminHandle> {
  const stateFile = resolve(options.stateFile)
  const logFile = resolve(options.logFile)
  const desktopFlows = new Map<string, FakeDesktopFlow>()
  const server: Server = createServer((request, response) => {
    void handleRequest(request, response)
  })

  async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    const method = (request.method ?? 'GET').toUpperCase()
    const rawClient = request.headers['x-client']
    const xClient = Array.isArray(rawClient) ? (rawClient[0] ?? null) : rawClient ?? null
    const auth = request.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const hasToken = token.length > 0

    const finish = (status: number, body: string): void => {
      sendJson(response, status, body)
      logLine(logFile, { method, path, status, xClient, hasToken })
    }

    if (method === 'OPTIONS') {
      response.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'Authorization, Content-Type, x-client, x-polo-client, x-polo-trace-id',
      })
      response.end()
      logLine(logFile, { method, path, status: 204, xClient, hasToken })
      return
    }

    if (path === '/api/auth/config' && method === 'GET') {
      // browserLoginEnabled 只在显式开启时出现：缺省字段被客户端解析为 false
      //（部署开关默认关），off 模式下按钮禁用并提示不可用——POO-401 后没有
      // 密码表单可回退。
      const browserLogin = browserLoginMode === 'off' ? {} : { browserLoginEnabled: true }
      finish(200, JSON.stringify({ phoneAuthEnabled: false, selfRegistrationEnabled: false, ...browserLogin }))
      return
    }

    // === POO-338：浏览器登录 flow（init / poll / 裁决控制端点 / authorize 页） ===
    if (path === '/api/auth/desktop-login/init' && method === 'POST') {
      if (browserLoginMode === 'init-disabled') {
        finish(403, errorBody('browser_login_disabled', '假服务：浏览器登录已禁用'))
        return
      }
      if (browserLoginMode === 'init-rate-limited') {
        finish(429, errorBody('rate_limited', '假服务：请求过于频繁'))
        return
      }
      // POO-401：init 读请求体，lang 只认 zh|en（与上游 POL-394 的契约面一致），
      // 合法时拼进 authorizeUrl 并记到 flow；其他值 400，链接逐字不含 lang。
      const body = await readBody(request)
      let parsed: { lang?: unknown } = {}
      try { parsed = JSON.parse(body) as { lang?: unknown } } catch { /* 保持空对象 */ }
      const lang = parsed.lang
      if (lang !== undefined && lang !== 'zh' && lang !== 'en') {
        finish(400, errorBody('validation_error', `lang 必须是 zh 或 en，收到：${String(lang)}`))
        return
      }
      // base64url(randomBytes(32)) 恰为 43 位，匹配客户端 schema 的正则。
      const flowId = randomBytes(32).toString('base64url')
      const pollToken = randomBytes(32).toString('base64url')
      const authorizeUrl = `${boundOrigin}/desktop-login/authorize?flow=${flowId}${typeof lang === 'string' ? `&lang=${lang}` : ''}`
      desktopFlows.set(flowId, {
        flowId,
        pollToken,
        decision: 'pending',
        createdAt: Date.now(),
        lang: lang === 'zh' || lang === 'en' ? lang : undefined,
        authorizeUrl,
      })
      finish(200, JSON.stringify({
        flowId,
        pollToken,
        authorizeUrl,
        pollIntervalMs: 500,
        expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
      }))
      return
    }

    if (path === '/api/auth/desktop-login/poll' && method === 'POST') {
      const body = await readBody(request)
      let parsed: { flowId?: string; pollToken?: string } = {}
      try { parsed = JSON.parse(body) as { flowId?: string; pollToken?: string } } catch { /* 保持空对象 */ }
      const flow = parsed.flowId ? desktopFlows.get(parsed.flowId) : undefined
      if (!flow || flow.pollToken !== parsed.pollToken) {
        finish(403, errorBody('flow_invalid', '登录流程不存在或已失效'))
        return
      }
      if (Date.now() > flow.createdAt + 5 * 60_000) {
        desktopFlows.delete(flow.flowId)
        finish(200, JSON.stringify({ status: 'expired' }))
        return
      }
      if (flow.decision === 'deny') {
        desktopFlows.delete(flow.flowId)
        finish(200, JSON.stringify({ status: 'denied' }))
        return
      }
      if (flow.decision === 'approve') {
        desktopFlows.delete(flow.flowId)
        const accessToken = randomBytes(24).toString('hex')
        const refreshToken = randomBytes(24).toString('hex')
        issuedTokens.add(accessToken)
        finish(200, JSON.stringify({
          status: 'ready',
          accessToken,
          refreshToken,
          expiresIn: 3600,
          user: FAKE_USER,
        }))
        return
      }
      finish(200, JSON.stringify({ status: 'pending', pollIntervalMs: 500 }))
      return
    }

    // 测试裁决端点：E2E harness 用它扮演「用户在浏览器里点了同意/拒绝」，
    // 不依赖真开浏览器交互。只绑回环，无鉴权。
    if (path === '/api/auth/desktop-login/decide' && method === 'POST') {
      const body = await readBody(request)
      let parsed: { flowId?: string; decision?: string } = {}
      try { parsed = JSON.parse(body) as { flowId?: string; decision?: string } } catch { /* 保持空对象 */ }
      const flow = parsed.flowId ? desktopFlows.get(parsed.flowId) : undefined
      if (!flow) {
        finish(404, errorBody('flow_invalid', '流程不存在'))
        return
      }
      if (parsed.decision !== 'approve' && parsed.decision !== 'deny') {
        finish(400, errorBody('validation_error', 'decision 必须是 approve 或 deny'))
        return
      }
      flow.decision = parsed.decision
      finish(200, JSON.stringify({ ok: true, decision: flow.decision }))
      return
    }

    // 测试观察端点：journey 靠它拿到等待中的 flowId 去调 decide（请求日志不记
    // 请求体，pollToken 不进这里——公开标识 flowId 才允许出这个门）。
    if (path === '/api/auth/desktop-login/flows' && method === 'GET') {
      // POO-401：每项带 lang（未带语言是 null）与 authorizeUrl——journey 用它
      // 核对「flow 的语言与页面语言一致、链接含 lang」。pollToken 不出这个门。
      finish(200, JSON.stringify({
        flows: [...desktopFlows.values()]
          .filter((flow) => flow.decision === 'pending')
          .map((flow) => ({ flowId: flow.flowId, createdAt: flow.createdAt, lang: flow.lang ?? null, authorizeUrl: flow.authorizeUrl ?? null }))
          .sort((a, b) => a.createdAt - b.createdAt),
      }))
      return
    }

    // authorize 页：真实打开浏览器时可见的确认页；approve/deny 调上面的裁决端点。
    if (path === '/desktop-login/authorize' && method === 'GET') {
      const flowId = url.searchParams.get('flow') ?? ''
      const flow = desktopFlows.get(flowId)
      response.writeHead(flow ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' })
      response.end(`<!doctype html><html lang="zh"><meta charset="utf-8"><title>Polo AI 浏览器登录</title>
<body style="font-family: sans-serif; max-width: 420px; margin: 60px auto; text-align: center;">
<h1>Polo AI 浏览器登录</h1>
${flow
  ? `<p>假服务确认页（测试夹具）。在应用里等待登录完成。</p>
<button onclick="decide('approve')" style="padding:8px 24px; font-size:16px;">确认登录</button>
<button onclick="decide('deny')" style="padding:8px 24px; font-size:16px;">拒绝</button>
<script>function decide(d){fetch('/api/auth/desktop-login/decide',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({flowId:${JSON.stringify(flowId)},decision:d})}).then(()=>document.body.append(d==='approve'?'<p>已确认，回到应用。</p>':'<p>已拒绝，回到应用重试。</p>'))}</script>`
  : '<p>登录流程不存在或已结束，请回到应用重新开始。</p>'}
</body></html>`)
      return
    }

    if (path === '/api/auth/login' && method === 'POST') {
      const body = await readBody(request)
      let parsed: { identifier?: string; password?: string } = {}
      try { parsed = JSON.parse(body) as { identifier?: string; password?: string } } catch { /* 保持空对象 */ }
      if (xClient !== 'polo-webui' || !parsed.identifier || !parsed.password) {
        finish(400, errorBody('validation_error', '缺少 x-client: polo-webui 或账号字段'))
        return
      }
      if (parsed.identifier !== FAKE_IDENTIFIER || parsed.password !== FAKE_PASSWORD) {
        finish(401, errorBody('invalid_credentials', '账号或密码不正确'))
        return
      }
      const accessToken = randomBytes(24).toString('hex')
      const refreshToken = randomBytes(24).toString('hex')
      issuedTokens.add(accessToken)
      finish(200, JSON.stringify({
        accessToken,
        refreshToken,
        expiresIn: 3600,
        user: FAKE_USER,
      }))
      return
    }

    if (path === '/api/auth/validate' && method === 'POST') {
      if (!hasToken || !issuedTokens.has(token)) {
        finish(401, errorBody('invalid_token', '令牌无效'))
        return
      }
      finish(200, JSON.stringify({ valid: true, user: FAKE_USER, configVersion: null }))
      return
    }

    if (path === '/api/llm-connections' && method === 'GET') {
      // 登录后的连接同步会调这个端点（syncAdminConnections → getLlmConnections）。
      // 空连接列表：只证明登录链路通，不注入任何计算配置。
      if (!hasToken || !issuedTokens.has(token)) {
        finish(401, errorBody('invalid_token', '令牌无效'))
        return
      }
      finish(200, JSON.stringify({
        configVersion: 'fake-config-1',
        connections: [],
        defaultConnection: null,
      }))
      return
    }

    if (path === '/api/me/product-spaces' && method === 'GET') {
      if (!hasToken || !issuedTokens.has(token)) {
        finish(401, errorBody('invalid_token', '令牌无效'))
        return
      }
      finish(200, JSON.stringify({
        contractVersion: 1,
        personalProductSpaceId: 'ps_fake_personal',
        productSpaces: [{
          id: 'ps_fake_personal',
          kind: 'personal',
          name: '我的空间',
          accessMode: 'active',
          payer: { kind: 'account' },
        }],
      }))
      return
    }

    if (path.startsWith('/api/')) {
      finish(404, errorBody('not_found', `假服务没有实现 ${method} ${path}`))
      return
    }
    finish(404, errorBody('not_found', 'not found'))
  }

  return new Promise((resolvePromise, rejectPromise) => {
    server.once('error', (error) => rejectPromise(error))
    // 端口由系统分配（port 0），只绑回环地址。
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      boundOrigin = `http://127.0.0.1:${port}`
      const state: FakeAdminState = { port, pid: process.pid, origin: boundOrigin }
      try {
        writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
      } catch (error) {
        server.close()
        rejectPromise(error instanceof Error ? error : new Error(String(error)))
        return
      }
      resolvePromise({
        port,
        origin: state.origin,
        pid: process.pid,
        marker: null,
        async close() {
          await new Promise<void>((done) => {
            server.close(() => done())
            server.closeAllConnections()
          })
        },
      })
    })
  })
}

/**
 * launch.ts 的入口：以 detached 子进程方式单独起假服务
 * （bun fake-admin.ts --state <文件> --log <文件>），等状态文件出现后返回句柄。
 */
export async function startFakeAdmin(options: FakeAdminOptions & { scriptPath?: string; waitTimeoutMs?: number }): Promise<FakeAdminHandle> {
  const scriptPath = options.scriptPath ?? join(import.meta.dir, 'fake-admin.ts')
  const stateFile = resolve(options.stateFile)
  const stdoutFd = openSync(`${stateFile}.stdout.log`, 'a', 0o600)
  const stderrFd = openSync(`${stateFile}.stderr.log`, 'a', 0o600)
  const child = spawn(process.execPath, [scriptPath, '--state', stateFile, '--log', resolve(options.logFile)], {
    stdio: ['ignore', stdoutFd, stderrFd],
    detached: true,
  })
  child.unref()

  const deadline = Date.now() + (options.waitTimeoutMs ?? 30000)
  while (Date.now() < deadline) {
    if (existsSync(stateFile)) {
      try {
        const state = JSON.parse(readFileSync(stateFile, 'utf8')) as FakeAdminState
        if (typeof state.port === 'number' && state.port > 0) {
          return {
            port: state.port,
            origin: state.origin,
            pid: state.pid,
            marker: stateFile,
        async close() {
          // 正常清理由 launch 的 terminateLaunched 按标记做；这里是兜底。
          // 发信号前先核对：这个进程的命令行确实带着本实例的状态文件路径（防 pid 复用误杀）。
          const ps = spawnSync('ps', ['-o', 'command=', '-p', String(state.pid)], { encoding: 'utf8' })
          if (!(ps.stdout ?? '').includes(stateFile)) return
          try { process.kill(state.pid, 'SIGTERM') } catch { /* 已退出 */ }
        },
          }
        }
      } catch { /* 半截文件，继续等 */ }
    }
    await new Promise((done) => setTimeout(done, 200))
  }
  try { child.kill('SIGTERM') } catch { /* 已退出 */ }
  throw new Error(`假服务 ${options.waitTimeoutMs ?? 30000}ms 内没有写出状态文件 ${stateFile}`)
}

if (import.meta.main) {
  const argv = process.argv.slice(2)
  const getArg = (name: string): string | undefined => {
    const index = argv.indexOf(name)
    return index >= 0 ? argv[index + 1] : undefined
  }
  const stateFile = getArg('--state')
  if (!stateFile) {
    console.error('[fake-admin] 用法：bun fake-admin.ts --state <状态文件> [--log <请求日志>]')
    process.exitCode = 2
  } else {
    const logFile = getArg('--log') ?? `${stateFile}.requests.jsonl`
    void startFakeAdminServer({ stateFile, logFile }).then((handle) => {
      console.error(`[fake-admin] listening on ${handle.origin} (pid ${process.pid})`)
    }, (error) => {
      console.error(`[fake-admin] 启动失败：${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 1
    })
  }
}
