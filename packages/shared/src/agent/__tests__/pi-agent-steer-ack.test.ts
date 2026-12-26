import { describe, expect, it } from 'bun:test'
import { PiAgent } from '../pi-agent.ts'
import { AbortReason } from '../backend/types.ts'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BackendConfig } from '../backend/types.ts'

/**
 * POO-502 — the Pi engine wrapper's steer-ack contract (mirror of
 * pi-agent-error-handling.test.ts: real wrapper + captured event-queue
 * enqueues + injected subprocess lines). The Claude channel reports an
 * undelivered steer as `steer_undelivered` and the session layer re-queues
 * it; the Pi channel used to have NO such report — a steer the worker never
 * delivered (cold start, turn just finalized) stayed "handed off" and the
 * user's message was lost for good.
 */

function createConfig(): BackendConfig {
  return {
    provider: 'pi',
    workspace: {
      id: 'ws-test',
      name: 'Test Workspace',
      rootPath: '/tmp/polo-ai-test',
    } as any,
    session: {
      id: 'session-test',
      workspaceRootPath: '/tmp/polo-ai-test',
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
    } as any,
    isHeadless: true,
  }
}

interface FakeStdin {
  writable: boolean
  writes: string[]
}

function fakeChild(options: { writable: boolean; writes?: string[] }): { kill: () => void; stdin: FakeStdin } {
  const writes = options.writes ?? []
  return {
    kill: () => {},
    stdin: {
      writable: options.writable,
      writes,
      write: (line: string) => { writes.push(line) },
    } as FakeStdin & { write: (line: string) => void },
  }
}

/** Send one steer through the real wrapper and return the id it put on the wire. */
function steerThrough(agent: PiAgent, writes: string[], message: string): string | null {
  const accepted = agent.redirect(message)
  if (!accepted) return null
  const line = writes.at(-1)!
  const parsed = JSON.parse(line) as { type: string; id?: string; message: string }
  expect(parsed.type).toBe('steer')
  expect(parsed.message).toBe(message)
  return parsed.id ?? null
}

describe('PiAgent steer ack handling (POO-502)', () => {
  it('accepted:false retires the entry and enqueues steer_undelivered with the SENT text', () => {
    const agent = new PiAgent(createConfig())
    const enqueued: any[] = []
    ;(agent as any).eventQueue.enqueue = (event: any) => { enqueued.push(event) }
    const writes: string[] = []
    ;(agent as any).subprocess = fakeChild({ writable: true, writes })
    ;(agent as any)._isProcessing = true

    const steerId = steerThrough(agent, writes, 'the second message')
    expect(steerId).toBeString()
    expect((agent as any).pendingSteerAcks.get(steerId)).toBe('the second message')

    ;(agent as any).handleLine(JSON.stringify({ type: 'steer_ack', id: steerId, accepted: false }))

    expect(enqueued).toEqual([{ type: 'steer_undelivered', message: 'the second message' }])
    expect((agent as any).pendingSteerAcks.has(steerId!)).toBe(false)
    agent.destroy()
  })

  it('accepted:true retires the entry and reports nothing', () => {
    const agent = new PiAgent(createConfig())
    const enqueued: any[] = []
    ;(agent as any).eventQueue.enqueue = (event: any) => { enqueued.push(event) }
    const writes: string[] = []
    ;(agent as any).subprocess = fakeChild({ writable: true, writes })
    ;(agent as any)._isProcessing = true

    const steerId = steerThrough(agent, writes, 'steered mid-stream')
    ;(agent as any).handleLine(JSON.stringify({ type: 'steer_ack', id: steerId, accepted: true }))

    expect(enqueued).toEqual([])
    expect((agent as any).pendingSteerAcks.size).toBe(0)
    agent.destroy()
  })

  it('an ack for an unknown/stale id is dropped silently', () => {
    const agent = new PiAgent(createConfig())
    const enqueued: any[] = []
    ;(agent as any).eventQueue.enqueue = (event: any) => { enqueued.push(event) }

    ;(agent as any).handleLine(JSON.stringify({ type: 'steer_ack', id: 'steer-404', accepted: false }))

    expect(enqueued).toEqual([])
    agent.destroy()
  })

  it('a non-writable stdin returns false WITHOUT the abort fallback', () => {
    const agent = new PiAgent(createConfig())
    let aborts = 0
    ;(agent as any).forceAbort = () => { aborts += 1 }
    const writes: string[] = []
    ;(agent as any).subprocess = fakeChild({ writable: false, writes })
    ;(agent as any)._isProcessing = true

    expect(agent.redirect('must not ride a dead stream')).toBe(false)
    expect(aborts).toBe(0)
    expect(writes).toEqual([])
    agent.destroy()
  })

  it('turn end with never-acked steers reports them undelivered BEFORE the queue completes (capability declared)', () => {
    const agent = new PiAgent(createConfig())
    const enqueued: any[] = []
    ;(agent as any).eventQueue.enqueue = (event: any) => { enqueued.push(event) }
    ;(agent as any).pendingSteerAcks.set('steer-1', 'never confirmed one')
    ;(agent as any).pendingSteerAcks.set('steer-2', 'never confirmed two')
    // The live subprocess advertised steer_ack in its ready capabilities.
    ;(agent as any).subprocessSteerAckSupported = true

    ;(agent as any).handleSubprocessEvent({ type: 'agent_end', messages: [] })

    // Both reports are enqueued before the queue completes (the adapter's own
    // `complete` mapping may ride ahead — same order as the Claude channel's
    // finally), FIFO by ack registration.
    const undelivered = enqueued.filter((event: any) => event.type === 'steer_undelivered')
    expect(undelivered).toEqual([
      { type: 'steer_undelivered', message: 'never confirmed one' },
      { type: 'steer_undelivered', message: 'never confirmed two' },
    ])
    expect((agent as any).pendingSteerAcks.size).toBe(0)
    agent.destroy()
  })

  it('a USER stop (abort) clears the registry WITHOUT reporting — the session layer restores the texts', async () => {
    // POO-502 r3 (P1): "stopping means do not start new turns". The round-1
    // premise「中止也发」was wrong — the Claude channel's forceAbort /
    // interruptForHandoff drop pendingSteerMessage WITHOUT reporting
    // (claude-agent.ts), and a report pushed into cancelProcessing's
    // just-emptied queue would auto-start a turn the user asked to stop.
    const agent = new PiAgent(createConfig())
    const enqueued: any[] = []
    ;(agent as any).eventQueue.enqueue = (event: any) => { enqueued.push(event) }
    ;(agent as any).pendingSteerAcks.set('steer-3', 'stopped steer')
    ;(agent as any).subprocessSteerAckSupported = true
    const writes: string[] = []
    ;(agent as any).subprocess = fakeChild({ writable: true, writes })

    await agent.abort()

    expect(enqueued.filter((event: any) => event.type === 'steer_undelivered')).toEqual([])
    expect((agent as any).pendingSteerAcks.size).toBe(0)
    agent.destroy()
  })

  it('forceAbort(UserStop) suppresses; forceAbort(Redirect) still reports', () => {
    const agent = new PiAgent(createConfig())
    const enqueued: any[] = []
    ;(agent as any).eventQueue.enqueue = (event: any) => { enqueued.push(event) }
    ;(agent as any).subprocessSteerAckSupported = true
    const writes: string[] = []
    ;(agent as any).subprocess = fakeChild({ writable: true, writes })

    ;(agent as any).pendingSteerAcks.set('steer-4', 'stopped by stop button')
    agent.forceAbort(AbortReason.UserStop)
    expect(enqueued.filter((event: any) => event.type === 'steer_undelivered')).toEqual([])
    expect((agent as any).pendingSteerAcks.size).toBe(0)

    // Redirect keeps reporting: the aborted turn hands control back for a
    // NEW message, and the undelivered steer must be re-queued with it.
    ;(agent as any).pendingSteerAcks.set('steer-5', 'lost on redirect')
    agent.forceAbort(AbortReason.Redirect)
    expect(enqueued.filter((event: any) => event.type === 'steer_undelivered')).toEqual([
      { type: 'steer_undelivered', message: 'lost on redirect' },
    ])
    agent.destroy()
  })

  it('a late steer_ack:false arriving during a user stop is dropped silently', async () => {
    const agent = new PiAgent(createConfig())
    const enqueued: any[] = []
    ;(agent as any).eventQueue.enqueue = (event: any) => { enqueued.push(event) }
    ;(agent as any).subprocessSteerAckSupported = true
    const writes: string[] = []
    ;(agent as any).subprocess = fakeChild({ writable: true, writes })
    ;(agent as any)._isProcessing = true

    // The user stops (the suppression latch is set for this turn); the
    // worker's finalize lands its steer_ack(false) afterwards.
    await agent.abort()
    const steerId = steerThrough(agent, writes, 'raced steer')
    ;(agent as any).handleLine(JSON.stringify({ type: 'steer_ack', id: steerId, accepted: false }))

    expect(enqueued.filter((event: any) => event.type === 'steer_undelivered')).toEqual([])
    expect((agent as any).pendingSteerAcks.size).toBe(0)
    agent.destroy()
  })

  it('beginStopTeardown latches the suppression BEFORE the teardown await windows (r4 P2)', () => {
    // cancelProcessing latches the engine right at its record/queue teardown,
    // before the goal-pause durable-flush await — a steer_ack:false the
    // worker emits inside that window (model finishing a tool-free answer at
    // that exact moment) must clear silently, not re-queue behind the stop.
    const agent = new PiAgent(createConfig())
    const enqueued: any[] = []
    ;(agent as any).eventQueue.enqueue = (event: any) => { enqueued.push(event) }
    ;(agent as any).subprocessSteerAckSupported = true
    const writes: string[] = []
    ;(agent as any).subprocess = fakeChild({ writable: true, writes })
    ;(agent as any)._isProcessing = true

    // The session layer arms the latch (no abort yet — forceAbort comes only
    // after the teardown's awaits), then a steer acks false in the window.
    agent.beginStopTeardown()
    const steerId = steerThrough(agent, writes, 'steer acked inside the teardown window')
    ;(agent as any).handleLine(JSON.stringify({ type: 'steer_ack', id: steerId, accepted: false }))

    expect(enqueued.filter((event: any) => event.type === 'steer_undelivered')).toEqual([])
    expect((agent as any).pendingSteerAcks.size).toBe(0)
    agent.destroy()
  })

  it('a worker crash mid-turn reports never-acked steers before the queue closes (main-side registry is the last authority)', () => {
    const agent = new PiAgent(createConfig())
    const enqueued: any[] = []
    ;(agent as any).eventQueue.enqueue = (event: any) => { enqueued.push(event) }
    ;(agent as any)._isProcessing = true
    ;(agent as any).subprocessSteerAckSupported = true
    ;(agent as any).pendingSteerAcks.set('steer-6', 'steer into a crashed worker')

    const child = fakeChild({ writable: true, writes: [] })
    ;(agent as any).subprocess = child
    ;(agent as any).handleSubprocessExit(child as never, 1, null)

    const undelivered = enqueued.filter((event: any) => event.type === 'steer_undelivered')
    expect(undelivered).toEqual([{ type: 'steer_undelivered', message: 'steer into a crashed worker' }])
    expect((agent as any).pendingSteerAcks.size).toBe(0)
    agent.destroy()
  })

  it('an old subprocess without the capability keeps the status quo: no undelivered report', () => {
    const agent = new PiAgent(createConfig())
    const enqueued: any[] = []
    ;(agent as any).eventQueue.enqueue = (event: any) => { enqueued.push(event) }
    ;(agent as any).pendingSteerAcks.set('steer-4', 'old worker steer')
    // Capability never advertised (the ready line carried no steer_ack).
    ;(agent as any).subprocessSteerAckSupported = false

    ;(agent as any).handleSubprocessEvent({ type: 'agent_end', messages: [] })

    expect(enqueued.filter((event: any) => event.type === 'steer_undelivered')).toEqual([])
    agent.destroy()
  })

  it('the ready capabilities gate the fallback: steer_ack declared → on, absent → off', () => {
    const agent = new PiAgent(createConfig())

    ;(agent as any).handleLine(JSON.stringify({ type: 'ready', sessionId: null, capabilities: ['steer_ack'] }))
    expect((agent as any).subprocessSteerAckSupported).toBe(true)

    ;(agent as any).handleLine(JSON.stringify({ type: 'ready', sessionId: null }))
    expect((agent as any).subprocessSteerAckSupported).toBe(false)

    ;(agent as any).handleLine(JSON.stringify({ type: 'ready', sessionId: null, capabilities: ['other'] }))
    expect((agent as any).subprocessSteerAckSupported).toBe(false)
    agent.destroy()
  })

  it('both subprocess-death exits sweep the steer registry BEFORE their complete() (structural, source-level)', () => {
    // handleSubprocessExit's processing branch and the spawn-error handler
    // both call eventQueue.complete(); the ack sweep must land before it —
    // after the terminal the main process stops consuming.
    const source = readFileSync(join(import.meta.dir, '..', 'pi-agent.ts'), 'utf-8')

    const exitStart = source.indexOf('private handleSubprocessExit(')
    const exitEnd = source.indexOf('Reject pending mini completions')
    expect(exitStart).toBeGreaterThanOrEqual(0)
    expect(exitEnd).toBeGreaterThan(exitStart)
    const exitBody = source.slice(exitStart, exitEnd)
    const exitFlush = exitBody.indexOf('this.flushPendingSteerAcksAsUndelivered();')
    const exitComplete = exitBody.indexOf('this.eventQueue.complete();')
    expect(exitFlush).toBeGreaterThanOrEqual(0)
    expect(exitComplete).toBeGreaterThan(exitFlush)

    const errorStart = source.indexOf("child.on('error', (error) => {")
    expect(errorStart).toBeGreaterThanOrEqual(0)
    const errorBody = source.slice(errorStart, errorStart + 1200)
    const errorFlush = errorBody.indexOf('this.flushPendingSteerAcksAsUndelivered();')
    const errorComplete = errorBody.indexOf('this.eventQueue.complete();')
    expect(errorFlush).toBeGreaterThanOrEqual(0)
    expect(errorComplete).toBeGreaterThan(errorFlush)
  })
})
