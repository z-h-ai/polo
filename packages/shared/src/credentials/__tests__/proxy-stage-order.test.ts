import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, request as httpRequest } from 'node:http'
import { enableDiagLog, disableDiagLog } from '../../diagnostics/diag-log'
import { startInvocationCredentialProxy } from '../invocation-credential-proxy'
import type { ManagedBillingLease } from '../managed-billing-observation'

// POO-409 W6: the managed admission is split into a durable stage and a
// network settle. The proxy must stage the final receipt BEFORE its last
// write, end the child's response, and only then settle over the network —
// the child never waits on the billing channel for its output, while
// proxy.close() still waits for the in-flight settle.

const dirs: string[] = []
afterEach(() => {
  disableDiagLog()
  dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true }))
})

const correlation = { header: 'X-Polo-Request-Id' as const, nonce: 'a'.repeat(32) }

/** A lease that records its own call order and can hold or fail each step. */
function recordingLease(control: { holdStage?: Promise<void>; holdSettle?: Promise<void>; failStage?: Error } = {}) {
  const ops: string[] = []
  const staged: unknown[] = []
  return {
    ops,
    staged,
    providerCorrelation: correlation,
    assertCurrent() {},
    async stage(result: unknown) {
      ops.push('stage')
      await control.holdStage
      if (control.failStage) throw control.failStage
      staged.push(result)
    },
    async settle() { ops.push('settle-start'); await control.holdSettle; ops.push('settle-end') },
  } as unknown as ManagedBillingLease & { ops: string[]; staged: unknown[] }
}

async function withUpstream(handler: (res: import('node:http').ServerResponse) => void | Promise<void>): Promise<{ url: string; close: () => Promise<void> }> {
  const upstream = createServer((_req, res) => { void handler(res) })
  // Under `bun test` the node:http Server lacks closeIdleConnections, and Bun's
  // agent keeps the upstream connection alive, so the sockets are destroyed
  // here and close() is bounded — a Bun quirk must not hang the suite.
  const sockets = new Set<import('node:net').Socket>()
  upstream.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)) })
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const address = upstream.address() as { port: number }
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await Promise.race([
        new Promise<void>(resolve => upstream.close(() => resolve())),
        new Promise<void>(resolve => setTimeout(resolve, 1000)),
      ])
    },
  }
}

const send = (proxy: { url: string; capability: string }) =>
  fetch(`${proxy.url}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${proxy.capability}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'allowed-model', stream: true, messages: [] }),
  })

async function waitFor(predicate: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

test('stage precedes the response end and settle only completes after it', async () => {
  let releaseStage!: () => void
  const holdStage = new Promise<void>(resolve => { releaseStage = resolve })
  let releaseSettle!: () => void
  const holdSettle = new Promise<void>(resolve => { releaseSettle = resolve })
  let releaseUpstream!: () => void
  const holdUpstream = new Promise<void>(resolve => { releaseUpstream = resolve })
  const lease = recordingLease({ holdStage, holdSettle })
  // One shared timeline for the lease steps and the child's own response
  // lifecycle, so the order is read off one array instead of guessed.
  const timeline = lease.ops as string[]
  const upstream = await withUpstream(async res => {
    res.setHeader('content-type', 'text/event-stream')
    res.write('data: {"choices":[{"delta":{"content":"ok"}}],"usage":{"prompt_tokens":3,"completion_tokens":1}}\n\n')
    await holdUpstream
    res.end()
  })
  const proxy = await startInvocationCredentialProxy({ upstreamBaseUrl: upstream.url, credential: 'fixture-private-key', credentialHeaders: [{ name: 'authorization', format: 'bearer' }] }, {
    billing: { async beforeSend() { return lease } },
  })
  try {
    const child = httpRequest(`${proxy.url}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${proxy.capability}`, 'content-type': 'application/json' } }, res => {
      res.on('data', chunk => { if (String(chunk).includes('delta')) timeline.push('child-content') })
      res.on('end', () => timeline.push('child-end'))
    })
    child.end(JSON.stringify({ model: 'allowed-model', stream: true, messages: [] }))
    // The provider stream is still open: the child already has content, but
    // nothing is staged yet.
    await waitFor(() => timeline.includes('child-content'), 'the child to receive content')
    expect(timeline).toEqual(['child-content'])
    releaseUpstream()
    await waitFor(() => timeline.includes('stage'), 'the durable stage')
    expect(timeline[1]).toBe('stage')
    // POO-409 review L4: the stage is HELD here. While the proxy is parked
    // inside its durable stage, the child's response must NOT have ended —
    // the end can only happen after the stage resolves. This makes the
    // ordering assertion itself fail if the stage is moved after
    // response.end() (the mutated code would push 'child-end' before 'stage'
    // can even start), instead of surviving on the secondary write-after-end
    // check alone.
    expect(timeline).not.toContain('child-end')
    releaseStage()
    await waitFor(() => lease.staged.length > 0, 'the held stage to record its receipt')
    expect(lease.staged[0]).toMatchObject({ outputDisposition: 'usable', terminalReason: 'transport_complete' })
    // The response ends while the settle is still held: the child never waits
    // on the billing channel, and close() keeps waiting for the settle.
    await waitFor(() => timeline.includes('settle-start'), 'the network settle to start')
    await waitFor(() => timeline.includes('child-end'), 'the child response to end')
    expect(timeline.indexOf('child-end')).toBeGreaterThan(timeline.indexOf('stage'))
    const closePromise = proxy.close()
    const settledFirst = await Promise.race([
      closePromise.then(() => 'closed'),
      new Promise(resolve => setTimeout(() => resolve('still-open'), 150)),
    ])
    expect(settledFirst).toBe('still-open')
    releaseSettle()
    await closePromise
    expect(timeline.indexOf('child-end')).toBeLessThan(timeline.indexOf('settle-end'))
    expect(timeline[timeline.length - 1]).toBe('settle-end')
  } finally {
    await upstream.close()
  }
}, 15000)

test('a broken upstream still stages the interrupted receipt and settles it', async () => {
  const lease = recordingLease()
  const upstream = await withUpstream(res => {
    res.setHeader('content-type', 'text/event-stream')
    res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')
    setTimeout(() => { res.socket?.destroy() }, 20)
  })
  const proxy = await startInvocationCredentialProxy({ upstreamBaseUrl: upstream.url, credential: 'fixture-private-key', credentialHeaders: [{ name: 'authorization', format: 'bearer' }] }, {
    billing: { async beforeSend() { return lease } },
  })
  try {
    const res = await send(proxy)
    await res.text().catch(() => '')
    await proxy.close()
    expect(lease.ops).toEqual(['stage', 'settle-start', 'settle-end'])
    expect(lease.staged[0]).toMatchObject({ terminalReason: 'transport_interrupted' })
  } finally { await upstream.close() }
}, 15000)

test('a stage failure surfaces to the child and close() still resolves', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polo-proxy-stage-order-')); dirs.push(dir)
  enableDiagLog({ filePath: join(dir, 'logs', 'diag.log') })
  const lease = recordingLease({ failStage: Object.assign(new Error('No space left on device'), { code: 'ENOSPC' }) })
  const upstream = await withUpstream(res => {
    res.setHeader('content-type', 'text/event-stream')
    res.write('data: {"choices":[{"delta":{"content":"ok"}}],"usage":{"prompt_tokens":3,"completion_tokens":1}}\n\n')
    res.end()
  })
  const proxy = await startInvocationCredentialProxy({ upstreamBaseUrl: upstream.url, credential: 'fixture-private-key', credentialHeaders: [{ name: 'authorization', format: 'bearer' }] }, {
    billing: { async beforeSend() { return lease } },
  })
  try {
    const body = await send(proxy).then(res => res.text())
    // The streamed chunks went out first; the stage failure must still end the
    // child's response with the local rejection text instead of hanging it.
    expect(body).toContain('Credential proxy upstream request failed')
    expect(lease.ops).toEqual(['stage', 'settle-start', 'settle-end'])
    expect(lease.staged).toHaveLength(0)
    await proxy.close()
    const record = readFileSync(join(dir, 'logs', 'diag.log'), 'utf8').split('\n').filter(Boolean)
      .map(line => JSON.parse(line) as Record<string, unknown>)
      .find(row => row.event === 'credential_proxy_rejected')
    expect(record).toBeDefined()
  } finally { await upstream.close() }
}, 15000)
