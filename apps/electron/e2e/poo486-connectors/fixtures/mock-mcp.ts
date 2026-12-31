/**
 * POO-638 card C (评审修订 1 / X3) — the journey's OWN minimal MCP mock.
 *
 * WHY: the e2e wizard drives the PRODUCTION chain connectTool →
 * validateMcpConnection (PoloMcpClient HTTP), whose seat URLs are REAL
 * internet hosts (mcp.tianyancha.com). Without a redirect the journey would
 * leave the machine — forbidden (harness 零真实网络纪律). This module is
 * the mock half; the harness main patches globalThis.fetch so requests to
 * the fixture hosts land HERE (127.0.0.1, loopback only).
 *
 * Protocol surface (just enough for the SDK handshake):
 *   POST initialize                → JSON-RPC result (serverInfo/capabilities)
 *   POST notifications/initialized → 202
 *   POST tools/list                → one schema-valid tool
 *   every other POST               → JSON-RPC error 404-ish
 *   GET (SSE stream attempt)       → 405
 * Auth: MCP POSTs must carry Authorization: `poo486-valid-key`; anything
 * else answers HTTP 401 — the production heuristic maps that to
 * needs-auth → key_invalid (TCC-03's inline-error path).
 *
 * Host routing: the fetch redirect encodes the ORIGINAL host as the FIRST
 * PATH SEGMENT (`https://mcp.tianyancha.com/v1` →
 * `http://127.0.0.1:<port>/mcp.tianyancha.com/v1`) — the loopback request's
 * Host header would otherwise be 127.0.0.1 and the mock could not tell the
 * MCP host from the OAuth-discovery host.
 *
 * OAuth modes (api.githubcopilot.com host only, PoloOAuth discovery):
 *   'hang'       every request PARKS (no reply) — the wizard's waiting step
 *                stays observable indefinitely;
 *   'fast-fail'  parked requests flush with 404 and new ones 404 at once —
 *                discovery exhausts and the chain fails (tool_oauth_failed).
 * The mode file is polled, so the orchestrator can flip mid-flight without
 * waiting for a new request to arrive.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFileSync } from 'node:fs'

export const MOCK_MCP_FIXTURE_KEY = 'poo486-valid-key'
/** The MCP hosts the fetch redirect maps to this mock (loopback only). */
export const MOCK_MCP_HOSTS = ['mcp.tianyancha.com', 'api.githubcopilot.com']

export interface MockMcpRequestRecord {
  at: number
  host: string
  method: string
  path: string
  authOk: boolean
  rpcMethod?: string
}

export interface MockMcpServer {
  port: number
  requests: MockMcpRequestRecord[]
  close: () => Promise<void>
}

interface MockMcpOptions {
  /** File whose trimmed content is the tianyancha-host mode ('ok' | 'down'). */
  mcpModeFile?: string
  /** File whose trimmed content is the github-host mode ('hang' | 'fast-fail'). */
  oauthModeFile?: string
  /** Evidence sink for the orchestrator's results.json. */
  onRecord?: (record: MockMcpRequestRecord) => void
}

function readMode(file: string | undefined, fallback: string): string {
  if (!file) return fallback
  try {
    const content = readFileSync(file, 'utf-8').trim()
    return content.length > 0 ? content : fallback
  } catch {
    return fallback
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
    ...extraHeaders,
  })
  res.end(payload)
}

function rpcResult(id: unknown, result: unknown): unknown {
  return { jsonrpc: '2.0', id, result }
}

function rpcError(id: unknown, code: number, message: string): unknown {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

/** One schema-valid tool — the property name matches the Anthropic pattern
 * so validateMcpConnection answers success:true (no invalid-schema detour). */
const MOCK_TOOLS = [
  {
    name: 'company_search',
    title: 'Company search',
    description: 'Search a company by keyword (poo486 mock).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        keyword: { type: 'string', description: 'Company name keyword' },
      },
      required: ['keyword'],
    },
  },
]

export function startMockMcpServer(options: MockMcpOptions = {}): Promise<MockMcpServer> {
  const { mcpModeFile, oauthModeFile, onRecord } = options
  const requests: MockMcpRequestRecord[] = []
  /** Requests parked by the oauth 'hang' mode, flushed with 404 on flip. */
  const parked: Array<{ res: ServerResponse }> = []
  let lastOauthMode = readMode(oauthModeFile, 'hang')

  /** Poll the oauth mode file: 'hang' → 'fast-fail' must RELEASE the parked
   * discovery requests (they will never be followed by new ones). */
  const modePoller = setInterval(() => {
    const mode = readMode(oauthModeFile, 'hang')
    if (mode !== lastOauthMode) {
      lastOauthMode = mode
      if (mode !== 'hang') {
        for (const parkedReq of parked.splice(0)) {
          try {
            sendJson(parkedReq.res, 404, { error: 'mock: oauth mode flipped' })
          } catch { /* client already gone */ }
        }
      }
    }
  }, 120)
  // Never hold the process open on our own account.
  modePoller.unref?.()

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      // The redirecting fetch encodes the ORIGINAL host as the first path
      // segment (`/<host>/<real-path>`); strip it back apart.
      const rawUrl = req.url ?? '/'
      const [firstSegment, ...restSegments] = rawUrl.replace(/^\//, '').split('/')
      const host = firstSegment ?? ''
      const path = restSegments.length > 0 ? `/${restSegments.join('/')}` : '/'
      const rawBody = Buffer.concat(chunks).toString('utf-8')
      let rpcMethod: string | undefined
      try {
        const parsed = JSON.parse(rawBody) as { method?: string }
        if (typeof parsed.method === 'string') rpcMethod = parsed.method
      } catch { /* not JSON — recorded without rpcMethod */ }

      const isOauthHost = host === 'api.githubcopilot.com'
      const record: MockMcpRequestRecord = {
        at: Date.now(),
        host,
        method: req.method ?? '',
        path,
        authOk: req.headers.authorization === MOCK_MCP_FIXTURE_KEY,
        ...(rpcMethod !== undefined ? { rpcMethod } : {}),
      }
      requests.push(record)
      onRecord?.(record)

      // OAuth discovery host: park or 404, per mode.
      if (isOauthHost) {
        const mode = readMode(oauthModeFile, 'hang')
        lastOauthMode = mode
        if (mode === 'hang') {
          parked.push({ res })
          return
        }
        sendJson(res, 404, { error: 'mock: oauth discovery refused' })
        return
      }

      // MCP host (tianyancha). Auth gate FIRST: a wrong/missing key answers
      // 401 before any protocol shape matters. The body SAYS "Unauthorized":
      // this SDK version throws `Error POSTing to endpoint: <body>` without
      // the numeric status, so the production heuristic
      // (classifyConnectionError) matches the word — a realistic 401 body —
      // and lands needs-auth → key_invalid (评审修订 7's documented mapping).
      if (!record.authOk) {
        sendJson(res, 401, { error: 'Unauthorized: mock rejected the credential' }, { 'www-authenticate': 'Bearer realm="poo486-mock"' })
        return
      }
      const mcpMode = readMode(mcpModeFile, 'ok')
      if (mcpMode === 'down') {
        // Simulate a dead endpoint: hang up without a response.
        res.destroy()
        return
      }
      if (req.method === 'GET') {
        // The streamable transport's SSE-side GET: refuse (HTTP-only client).
        sendJson(res, 405, { error: 'mock: GET not allowed' })
        return
      }
      let body: { id?: unknown; method?: string; params?: unknown } = {}
      try {
        body = JSON.parse(rawBody) as { id?: unknown; method?: string; params?: unknown }
      } catch {
        sendJson(res, 400, rpcError(null, -32700, 'mock: parse error'))
        return
      }
      const id = body.id ?? null
      if (body.method === 'notifications/initialized') {
        res.writeHead(202).end()
        return
      }
      if (body.method === 'initialize') {
        sendJson(res, 200, rpcResult(id, {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'poo486-mock-mcp', version: '1.0.0' },
        }))
        return
      }
      if (body.method === 'tools/list') {
        sendJson(res, 200, rpcResult(id, { tools: MOCK_TOOLS }))
        return
      }
      sendJson(res, 200, rpcError(id, -32601, `mock: method not implemented: ${body.method ?? 'unknown'}`))
    })
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      resolve({
        port,
        requests,
        close: async () => {
          clearInterval(modePoller)
          await new Promise<void>((done) => { server.close(() => done()) })
        },
      })
    })
  })
}
