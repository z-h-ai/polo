import { describe, expect, it } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { validateMcpConnection, validateStdioMcpConnection } from '../validation.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURE = (name: string) => join(HERE, 'fixtures', name)

describe('validateStdioMcpConnection', () => {
  it(
    'returns success and tool list for a spec-compliant stdio server',
    async () => {
      const result = await validateStdioMcpConnection({
        command: 'node',
        args: [FIXTURE('mcp-server-good.mjs')],
        timeout: 8000,
      })
      expect(result.success).toBe(true)
      expect(result.tools).toEqual(['echo'])
      expect(result.error).toBeUndefined()
    },
    15000,
  )

  it(
    'surfaces a framing hint when the server uses LSP-style Content-Length framing',
    async () => {
      const result = await validateStdioMcpConnection({
        command: 'node',
        args: [FIXTURE('mcp-server-lsp.mjs')],
        // Generous outer budget — the connect phase should fail well before this
        // either via timeout or via parse error → "Connection closed".
        timeout: 12000,
      })
      expect(result.success).toBe(false)
      expect(result.error).toBeDefined()
      // Specific framing diagnostic surfaced for any connect-phase failure.
      expect(result.error!).toContain('newline-delimited JSON-RPC')
      // Stderr surfaces in the error message.
      expect(result.error!).toContain('LSP-style framing')
      // The idle copy fires here because the SDK's stdio reader silently
      // skips lines that aren't valid JSON (the `Content-Length: …` header),
      // so connect never rejects on its own — the idle watchdog stops the wait.
      expect(result.error!).toContain('stderr silence')
    },
    // Generous outer budget — Bun's setTimeout can lag under test load, so
    // even though idleMs=6000 the wall-clock can stretch to 20+ seconds.
    45000,
  )

  it(
    'succeeds on a slow cold-start server that emits stderr activity throughout init',
    async () => {
      const result = await validateStdioMcpConnection({
        command: 'node',
        args: [FIXTURE('mcp-server-slow.mjs')],
        // Generous outer budget: the slow fixture takes ~12s of stderr noise
        // before it starts speaking MCP. The idle watchdog (default 8s) must
        // be reset by each stderr line, otherwise this test fails.
        timeout: 60000,
      })
      expect(result.success).toBe(true)
      expect(result.tools).toEqual(['ping'])
      expect(result.error).toBeUndefined()
    },
    60000,
  )

  it(
    'fails at the ceiling when a server floods stderr but never completes initialize',
    async () => {
      const result = await validateStdioMcpConnection({
        command: 'node',
        args: [FIXTURE('mcp-server-noisy-stuck.mjs')],
        // Use a short outer budget so the ceiling fires quickly. With
        // timeout=10000: connectIdleMs=5000, connectCeilingMs=8000.
        timeout: 10000,
      })
      expect(result.success).toBe(false)
      expect(result.error).toBeDefined()
      // "Stuck in startup" copy is distinct from the idle/framing copy.
      expect(result.error!).toContain('never completed the `initialize` handshake')
      expect(result.error!).toContain('package installer or build step')
    },
    // Generous outer budget — Bun's setTimeout can lag under test load
    // (observed up to 4x expected on this machine), so we leave plenty of
    // slack on top of the 8s ceiling.
    60000,
  )

  it(
    'returns a clean "command not found" message for ENOENT',
    async () => {
      const result = await validateStdioMcpConnection({
        command: '/definitely/not/a/real/command-xyzzy',
        args: [],
        timeout: 3000,
      })
      expect(result.success).toBe(false)
      expect(result.error).toBeDefined()
      expect(result.error!).toContain('Command not found')
      expect(result.error!).toContain('command-xyzzy')
    },
    10000,
  )

  it(
    'surfaces stderr output when the server exits immediately',
    async () => {
      const result = await validateStdioMcpConnection({
        command: 'node',
        args: ['-e', "process.stderr.write('boom from test server\\n'); process.exit(1);"],
        timeout: 5000,
      })
      expect(result.success).toBe(false)
      expect(result.error).toBeDefined()
      expect(result.error!.toLowerCase()).toContain('boom from test server')
    },
    15000,
  )

  it(
    'classifies an auth rejection on stderr as needs-auth (POO-637 评审修复 P2-2)',
    async () => {
      const result = await validateStdioMcpConnection({
        command: 'node',
        args: ['-e', "process.stderr.write('Error: 401 unauthorized - invalid token\\n'); process.exit(1);"],
        timeout: 5000,
      })
      expect(result.success).toBe(false)
      // The SAME heuristic as the HTTP classifier — a stdio server refusing
      // the presented credential lands in needs-auth (→ key_invalid bucket),
      // not in the network bucket.
      expect(result.errorType).toBe('needs-auth')
    },
    15000,
  )

  it(
    'keeps plain startup failures in the failed bucket (POO-637 评审修复 P2-2)',
    async () => {
      const result = await validateStdioMcpConnection({
        command: 'node',
        args: ['-e', "process.stderr.write('boom from test server\\n'); process.exit(1);"],
        timeout: 5000,
      })
      expect(result.success).toBe(false)
      expect(result.errorType).toBe('failed')
    },
    15000,
  )
})

// ============================================================
// HTTP error classification (POO-637 卡C e2e 缺口)
//
// MCP SDK 1.25.x with no authProvider throws
//   `Streamable HTTP error: Error POSTing to endpoint: <response body>`
// on a 401 — the status code never appears in the message, so the
// credential words live only in the body text. The classifier must read
// them there, exactly like the stdio catch reads the stderr tail.
// ============================================================
describe('validateMcpConnection HTTP error classification', () => {
  /** Stub that answers every request (initialize POST etc.) with `status` + `body`. */
  const serve = (status: number, body: string) =>
    Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response(body, { status, headers: { 'content-type': 'application/json' } }),
    })

  it(
    'classifies a 401 whose SDK message only names the credential in the body as needs-auth',
    async () => {
      const server = serve(401, '{"message":"invalid api key"}')
      try {
        const result = await validateMcpConnection({ mcpUrl: server.url.href })
        expect(result.success).toBe(false)
        // Proves we exercised the real SDK path: message carries the endpoint-POST
        // shape with the body inline and NO status code.
        expect(result.error).toContain('Error POSTing to endpoint')
        expect(result.error).toContain('invalid api key')
        expect(result.error).not.toContain('401')
        expect(result.errorType).toBe('needs-auth')
      } finally {
        await server.stop(true)
      }
    },
    15000,
  )

  it(
    'keeps a classic "401 Unauthorized" body in needs-auth (原有路径不回归)',
    async () => {
      const server = serve(401, '401 Unauthorized')
      try {
        const result = await validateMcpConnection({ mcpUrl: server.url.href })
        expect(result.success).toBe(false)
        expect(result.errorType).toBe('needs-auth')
      } finally {
        await server.stop(true)
      }
    },
    15000,
  )

  it(
    'keeps non-credential bodies (upstream timeout) out of needs-auth (不误归)',
    async () => {
      const server = serve(401, '{"message":"upstream timeout"}')
      try {
        const result = await validateMcpConnection({ mcpUrl: server.url.href })
        expect(result.success).toBe(false)
        expect(result.errorType).toBe('failed')
      } finally {
        await server.stop(true)
      }
    },
    15000,
  )
})
