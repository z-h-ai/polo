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
      finish(200, JSON.stringify({ phoneAuthEnabled: false, selfRegistrationEnabled: false }))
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
      const state: FakeAdminState = { port, pid: process.pid, origin: `http://127.0.0.1:${port}` }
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
