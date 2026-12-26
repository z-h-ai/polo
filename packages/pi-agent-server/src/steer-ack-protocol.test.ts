/**
 * POO-502 — the steer-ack protocol over a REAL subprocess, plus the
 * session-server wiring asserted structurally against the source.
 *
 * session-server.ts runs main() at module load and cannot be imported by a
 * test (same reason active-session-tools.test.ts scans the source), so the
 * functional half spawns the real server (mirror of
 * init-ready-protocol.test.ts) and drives the wire:
 *   - `ready` advertises `capabilities: ['steer_ack']`;
 *   - a steer arriving with NO open turn (nothing was ever prompted) is
 *     answered `steer_ack{accepted:false}` immediately — no session init wait,
 *     never dropped.
 *
 * The lost-message regression this locks in: the deployed worker used to
 * either drop the steer ("Steer ignored — no active session", cold start) or
 * leave it in the base queue with no next turn to pick it up (turn just
 * finished) — in both cases the main process had already recorded "handed
 * off" and the user never got a reply.
 */
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const SERVER_ENTRY = join(import.meta.dir, 'index.ts')
const SESSION_SERVER_SOURCE = readFileSync(join(import.meta.dir, 'session-server.ts'), 'utf-8')
const STEER_ACK_SOURCE = readFileSync(join(import.meta.dir, 'steer-ack.ts'), 'utf-8')

function spawnServer(): { proc: ReturnType<typeof Bun.spawn>; nextMessage: () => Promise<Record<string, unknown>> } {
  const proc = Bun.spawn({
    cmd: [process.execPath, SERVER_ENTRY],
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const nextMessage = createLineReader(
    proc.stdout as ReadableStream<Uint8Array>,
    () => 'pi-agent-server stdout closed before the expected message',
  )
  return { proc, nextMessage }
}

/**
 * JSONL line reader over a subprocess stdout stream (same reader shape as
 * init-ready-protocol.test.ts — created ONCE per stream, partial lines
 * buffered across reads).
 */
function createLineReader(
  stream: ReadableStream<Uint8Array>,
  closedError: () => string,
): () => Promise<Record<string, unknown>> {
  const decoder = new TextDecoder()
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  let buffer = ''
  return async (): Promise<Record<string, unknown>> => {
    reader ??= stream.getReader()
    try {
      for (;;) {
        const newlineIndex = buffer.indexOf('\n')
        if (newlineIndex >= 0) {
          const line = buffer.slice(0, newlineIndex).trim()
          buffer = buffer.slice(newlineIndex + 1)
          if (line) return JSON.parse(line) as Record<string, unknown>
          continue
        }
        const { value, done } = await reader.read()
        if (done) {
          reader.releaseLock()
          reader = null
          throw new Error(closedError())
        }
        buffer += decoder.decode(value, { stream: true })
      }
    } catch (error) {
      reader?.releaseLock()
      reader = null
      throw error
    }
  }
}

/** Extract the source of a top-level function up to the next declaration. */
function extractFunctionSource(source: string, signature: string): string {
  const start = source.indexOf(signature)
  expect(start).toBeGreaterThanOrEqual(0)
  const rest = source.slice(start + signature.length)
  let end = rest.length
  for (const marker of ['\nasync function ', '\nfunction ', '\nconst ', '\n// ====']) {
    const index = rest.indexOf(marker)
    if (index > 0) end = Math.min(end, index)
  }
  return rest
    .slice(0, end)
    .split('\n')
    .map(line => {
      const commentIndex = line.indexOf('//')
      return commentIndex >= 0 ? line.slice(0, commentIndex) : line
    })
    .join('\n')
}

describe('pi-agent-server steer-ack protocol (POO-502)', () => {
  it('ready advertises the steer_ack capability and a turn-less steer is answered accepted:false', async () => {
    const { proc, nextMessage } = spawnServer()
    try {
      proc.stdin.write(
        JSON.stringify({
          type: 'init',
          sessionId: 'steer-ack-protocol',
          workspaceRootPath: '/tmp',
          cwd: '/tmp',
        }) + '\n',
      )
      await proc.stdin.flush()

      const ready = await Promise.race([
        nextMessage(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timed out waiting for ready')), 20000)),
      ])
      expect(ready.type).toBe('ready')
      // PROTOCOL: the ready message declares the ack capability the main
      // process gates its turn-end undelivered fallback on.
      expect(Array.isArray(ready.capabilities)).toBe(true)
      expect(ready.capabilities).toContain('steer_ack')

      // NO OPEN TURN (no prompt was ever sent): the steer is rejected on the
      // spot — the cold-start window cannot silently eat it any more.
      proc.stdin.write(JSON.stringify({ type: 'steer', id: 'steer-1', message: 'second message before any turn' }) + '\n')
      await proc.stdin.flush()

      const ack = await Promise.race([
        nextMessage(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timed out waiting for steer_ack')), 20000)),
      ])
      expect(ack).toEqual({ type: 'steer_ack', id: 'steer-1', accepted: false })
    } finally {
      proc.kill()
    }
  }, 30000)
})

describe('session-server steer-ack wiring (structural, source-level)', () => {
  it('the inbound steer message type carries the optional ack id', () => {
    expect(SESSION_SERVER_SOURCE).toContain("{ type: 'steer'; id?: string; message: string }");
  });

  it('the outbound steer_ack message type is declared and joined to the union', () => {
    expect(SESSION_SERVER_SOURCE).toContain("interface OutboundSteerAck { type: 'steer_ack'; id: string; accepted: boolean }");
    expect(SESSION_SERVER_SOURCE).toContain('| OutboundSteerAck');
  });

  it('ready sends the steer_ack capability', () => {
    expect(SESSION_SERVER_SOURCE).toContain("capabilities: ['steer_ack']");
  });

  it('case steer routes through the controller instead of steering the session directly', () => {
    const body = extractFunctionSource(SESSION_SERVER_SOURCE, 'async function processMessage(');
    expect(body).toContain('steerAck.handleSteer(msg.message, msg.id)');
    // The direct `piSession.steer(...)` call is gone from the switch case.
    expect(body).not.toContain('piSession.steer(');
  });

  it('handleAdmittedPrompt opens the steer gate when the runtime takes over the turn', () => {
    const body = extractFunctionSource(SESSION_SERVER_SOURCE, 'async function handleAdmittedPrompt(');
    const runtimeAssignIndex = body.indexOf('activeTurnRuntime = runtime;');
    const beginTurnIndex = body.indexOf('steerAck.beginTurn()');
    expect(runtimeAssignIndex).toBeGreaterThanOrEqual(0);
    expect(beginTurnIndex).toBeGreaterThan(runtimeAssignIndex);
  });

  it('the runtime emit closures sweep the steer acks BEFORE the terminal events hit the wire', () => {
    const body = extractFunctionSource(SESSION_SERVER_SOURCE, 'async function handleAdmittedPrompt(');
    // Both closures intercept first, send second.
    const emitEventIndex = body.indexOf('emitEvent: event =>');
    const forwardEventIndex = body.indexOf('forwardEvent: event =>');
    expect(emitEventIndex).toBeGreaterThan(0);
    expect(forwardEventIndex).toBeGreaterThan(emitEventIndex);
    const closures = body.slice(emitEventIndex, body.indexOf('activeTurnRuntime = runtime;'));
    expect(closures).toContain('steerAckBeforeTerminalEvent(event);');
    const firstSend = closures.indexOf('send({ type: \'event\'');
    const firstSweep = closures.indexOf('steerAckBeforeTerminalEvent(event);');
    expect(firstSweep).toBeGreaterThanOrEqual(0);
    expect(firstSend).toBeGreaterThan(firstSweep);
  });

  it('the legacy error catch sweeps BEFORE its error + agent_end events', () => {
    const body = extractFunctionSource(SESSION_SERVER_SOURCE, 'async function handleAdmittedPrompt(');
    const catchIndex = body.indexOf('} catch (error) {');
    expect(catchIndex).toBeGreaterThan(0);
    const tail = body.slice(catchIndex);
    const sweepIndex = tail.indexOf('steerAck.closeTurn();');
    const legacyEndIndex = tail.indexOf('emitLegacyTurnEnd(');
    const errorSendIndex = tail.indexOf("send({ type: 'error'");
    const agentEndIndex = tail.indexOf("event: { type: 'agent_end'");
    expect(sweepIndex).toBeGreaterThanOrEqual(0);
    expect(legacyEndIndex).toBeGreaterThan(sweepIndex);
    expect(errorSendIndex).toBeGreaterThan(sweepIndex);
    expect(agentEndIndex).toBeGreaterThan(sweepIndex);
  });

  it('the FIFO-rejected exit (handlePrompt catch) also sweeps BEFORE its terminal events', () => {
    // handlePrompt's own declaration-to-declaration slice (the shared
    // extractor truncates at its first `const`, which precedes the catch).
    const start = SESSION_SERVER_SOURCE.indexOf('async function handlePrompt(');
    const end = SESSION_SERVER_SOURCE.indexOf('async function handleAdmittedPrompt(');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const body = SESSION_SERVER_SOURCE.slice(start, end);
    const catchIndex = body.indexOf('catch (error) {');
    expect(catchIndex).toBeGreaterThan(0);
    const tail = body.slice(catchIndex);
    const sweepIndex = tail.indexOf('steerAck.closeTurn();');
    const legacyEndIndex = tail.indexOf("emitLegacyTurnEnd(msg.canonicalTurnId, 'prompt_turn_rejected')");
    const errorSendIndex = tail.indexOf("send({ type: 'error'");
    const agentEndIndex = tail.indexOf("event: { type: 'agent_end'");
    expect(sweepIndex).toBeGreaterThanOrEqual(0);
    expect(legacyEndIndex).toBeGreaterThan(sweepIndex);
    expect(errorSendIndex).toBeGreaterThan(sweepIndex);
    expect(agentEndIndex).toBeGreaterThan(sweepIndex);
  });

  it('the per-turn subscription feeds the delivery reconcile', () => {
    const body = extractFunctionSource(SESSION_SERVER_SOURCE, 'async function handleAdmittedPrompt(');
    expect(body).toContain('steerAck.observeSdkEvent(event);');
    expect(body.indexOf('steerAck.observeSdkEvent(event);')).toBeLessThan(body.indexOf('handleSessionEvent(event, originalTurn)'));
  });

  it('handleInit resets the steer bookkeeping for the fresh session', () => {
    const body = extractFunctionSource(SESSION_SERVER_SOURCE, 'async function handleInit(');
    expect(body).toContain('steerAck.reset()');
  });

  it('the delivery reconcile is fully contained: safe reply + a body-wide catch', () => {
    // observeSdkEvent runs INSIDE the SDK's event dispatch — a throw there
    // would break the turn's event forwarding. The ack must ride the safe
    // reply wrapper AND the whole body must sit in a catch.
    const start = STEER_ACK_SOURCE.indexOf('observeSdkEvent(event: { type?: unknown; message?: unknown }): void {');
    const end = STEER_ACK_SOURCE.indexOf('reset(): void {');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const body = STEER_ACK_SOURCE.slice(start, end);
    expect(body).toContain('try {');
    expect(body).toContain('safeReply(id, true);');
    expect(body).not.toContain('host.reply(');
    expect(body).toContain('} catch (error) {');
    expect(body).toContain('delivery reconcile failed');
  });

  it('the controller never lets a steer failure escape into the read loop fallback', () => {
    // The module contract: handleSteer catches everything internally, so
    // processMessage's catch (which emits an error onto the running turn)
    // can never fire for a steer.
    expect(STEER_ACK_SOURCE).toContain('async handleSteer(message: string, id?: string): Promise<void>');
    const start = STEER_ACK_SOURCE.indexOf('async handleSteer(');
    const nextMethod = STEER_ACK_SOURCE.indexOf('observeSdkEvent(event: { type?: unknown; message?: unknown }): void {');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(nextMethod).toBeGreaterThan(start);
    const body = STEER_ACK_SOURCE.slice(start, nextMethod);
    expect(body).toContain('try {');
    expect(body).toContain('} catch (error) {');
    // All reply attempts funnel through the safe wrapper — a broken reply
    // channel can never reject handleSteer.
    expect(body).toContain('safeReply(id, false);');
    expect(body).not.toContain('host.reply(');
  });
});
