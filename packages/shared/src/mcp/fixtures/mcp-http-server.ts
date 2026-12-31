/**
 * POO-639 card D2 — the HTTP mock MCP server fixture (评审修订 7).
 *
 * A spec-shaped streamable-HTTP MCP server on node:http (Bun-compatible)
 * answering `initialize` + `tools/list` (+ `tools/call` echo) — the SAME
 * method surface as the stdio fixtures in __tests__/fixtures, over the
 * transport the connector seats actually ride (PoloMcpClient's
 * StreamableHTTPClientTransport).
 *
 * 「按头可返 401」: pass `requireBearer` and every request without a matching
 * `Authorization: Bearer <token>` is answered 401 — the oauth-seat harness
 * (TCD-04 / card C e2e: stale token → pool connect failure → seat degraded).
 *
 * Deliberately NOT under __tests__/ so another package's e2e (card C) can
 * import it through the `@polo-ai/shared/mcp/fixtures/http-mcp-server`
 * subpath export without dragging test files into its module graph. Node-only
 * (binds a loopback port) — never through the renderer barrel.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

/** The one tool the fixture serves by default (same shape as stdio echo). */
const DEFAULT_TOOLS = [
  {
    name: 'echo',
    description: 'Echo input back',
    inputSchema: {
      type: 'object' as const,
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
  },
]

const FALLBACK_PROTOCOL_VERSION = '2025-06-18'

export interface McpHttpFixtureTool {
  name: string
  description?: string
  inputSchema: Record<string, unknown>
}

export interface McpHttpFixtureRequest {
  method?: string
  /** Lower-cased request headers of the raw HTTP call. */
  headers: Record<string, string | string[] | undefined>
  /** Parsed JSON-RPC body (POST only). */
  body?: unknown
}

export interface McpHttpFixture {
  /** Loopback URL to hand to a connector seat / PoloMcpClient (…/mcp). */
  url: string
  port: number
  /** Every observed request, in arrival order (401s included). */
  requests: McpHttpFixtureRequest[]
  /**
   * When set, requests whose Authorization header is not exactly
   * `Bearer <token>` are answered 401. Flip it live to stage a token
   * expiring between two pool syncs.
   */
  requireBearer: string | null
  close(): Promise<void>
}

export interface StartMcpHttpFixtureOptions {
  tools?: McpHttpFixtureTool[]
  /** Start with the bearer gate armed (default: open endpoint). */
  requireBearer?: string
  /** Server name reported in the initialize result. */
  serverName?: string
}

function isAuthorized(request: IncomingMessage, requireBearer: string | null): boolean {
  if (requireBearer === null) return true
  const header = request.headers.authorization
  return typeof header === 'string' && header === `Bearer ${requireBearer}`
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  const raw = Buffer.concat(chunks).toString('utf-8')
  if (!raw) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

function sendJson(response: ServerResponse, status: number, payload?: unknown): void {
  const body = payload === undefined ? '' : JSON.stringify(payload)
  response.writeHead(status, body === ''
    ? { connection: 'close' }
    : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  response.end(body)
}

/**
 * Start the fixture on an ephemeral loopback port. Await the returned
 * handle; `close()` drains the server (resolves once the port is released).
 */
export function startMcpHttpFixture(options: StartMcpHttpFixtureOptions = {}): Promise<McpHttpFixture> {
  const tools = options.tools ?? DEFAULT_TOOLS
  const serverName = options.serverName ?? 'mcp-http-fixture'
  const requests: McpHttpFixtureRequest[] = []
  let requireBearer = options.requireBearer ?? null

  const server: Server = createServer((request, response) => {
    const observed: McpHttpFixtureRequest = {
      method: request.method,
      headers: request.headers,
    }
    requests.push(observed)

    if (!isAuthorized(request, requireBearer)) {
      // MCP-auth-shaped 401: the client surfaces it as a connection error,
      // the validateMcpConnection heuristic buckets it needs-auth.
      sendJson(response, 401, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Unauthorized: valid bearer token required' },
      })
      return
    }

    if (request.method === 'DELETE') {
      // Streamable HTTP session termination (PoloMcpClient.close sends it).
      sendJson(response, 200)
      return
    }
    if (request.method !== 'POST') {
      // No SSE stream on GET — 405 is the spec's answer for a JSON-only server.
      sendJson(response, 405, { error: 'Method not allowed; POST JSON-RPC only' })
      return
    }

    void (async () => {
      const body = await readJsonBody(request)
      observed.body = body
      const rpc = body as { id?: unknown; method?: string; params?: { protocolVersion?: unknown; arguments?: Record<string, unknown> } } | undefined
      if (!rpc || typeof rpc.method !== 'string') {
        sendJson(response, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
        return
      }
      // A notification carries no id — acknowledged with 202 and no body.
      if (rpc.id === undefined || rpc.id === null) {
        sendJson(response, 202)
        return
      }
      switch (rpc.method) {
        case 'initialize':
          sendJson(response, 200, {
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              // Echo the client's requested version when supported-shaped,
              // else the fixture default — the SDK client validates it.
              protocolVersion: typeof rpc.params?.protocolVersion === 'string'
                ? rpc.params.protocolVersion
                : FALLBACK_PROTOCOL_VERSION,
              capabilities: { tools: {} },
              serverInfo: { name: serverName, version: '1.0.0' },
            },
          })
          return
        case 'tools/list':
          sendJson(response, 200, {
            jsonrpc: '2.0',
            id: rpc.id,
            result: { tools },
          })
          return
        case 'tools/call': {
          const args = rpc.params?.arguments ?? {}
          sendJson(response, 200, {
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              content: [{ type: 'text', text: typeof args.text === 'string' ? args.text : JSON.stringify(args) }],
              isError: false,
            },
          })
          return
        }
        default:
          sendJson(response, 200, {
            jsonrpc: '2.0',
            id: rpc.id,
            error: { code: -32601, message: `Method not found: ${rpc.method}` },
          })
      }
    })().catch(() => sendJson(response, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } }))
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close()
        reject(new Error('fixture listen failed'))
        return
      }
      resolve({
        url: `http://127.0.0.1:${address.port}/mcp`,
        port: address.port,
        requests,
        get requireBearer() {
          return requireBearer
        },
        set requireBearer(token: string | null) {
          requireBearer = token
        },
        close: () => new Promise<void>((closeResolve, closeReject) => {
          server.close(() => closeResolve())
          server.once('error', closeReject)
        }),
      })
    })
  })
}
