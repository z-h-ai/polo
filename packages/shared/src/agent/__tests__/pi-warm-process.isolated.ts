/**
 * POO-438: the single-slot warm Pi subprocess pool. Each case drives REAL
 * child processes (a trivial node script standing in for the pi server) and
 * pins:
 *   - fingerprint match → the child is handed over exactly once and the slot
 *     is cleared (a second acquire gets null);
 *   - fingerprint mismatch → null and the warm child is KEPT (by design —
 *     the prewarmed profile may still claim it; the TTL collects it);
 *   - an exited warm child → null and the slot is freed;
 *   - TTL expiry → the child is disposed;
 *   - disposeWarmPiSubprocess() kills the child;
 *   - a prewarmed child is indistinguishable from a fresh spawn for the
 *     adopter: it is alive, has no readers on its stdio yet, and an `init`
 *     written to its stdin is answered (the JSONL handshake still works on
 *     the adopted child).
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, existsSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  WARM_PI_PROFILE_MANAGED_DESKTOP,
  acquirePiSubprocess,
  computeWarmPiFingerprint,
  disposeWarmPiSubprocess,
  hasWarmPiSubprocess,
  prewarmPiSubprocess,
  warmPiSlotTtlTimerIsUnrefForTests,
  type WarmPiSpawnSpec,
} from '../pi-warm-process'

const BASE_SPEC: WarmPiSpawnSpec = {
  nodePath: process.execPath,
  args: ['-e', 'process.stdin.resume()'],
  cwd: tmpdir(),
  env: { POLO_AI_DEBUG: '0', POLO_PROXY: 'http://unit' },
  profile: WARM_PI_PROFILE_MANAGED_DESKTOP,
}

function specWith(overrides: Partial<WarmPiSpawnSpec>): WarmPiSpawnSpec {
  return { ...BASE_SPEC, ...overrides }
}

async function waitForCondition(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/** A terminated child reports EITHER an exit code (natural exit) or a signal
 *  code (killed) — the pool treats both as dead. */
function isExited(child: { exitCode: number | null; signalCode: string | null }): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

beforeEach(() => {
  disposeWarmPiSubprocess()
})

afterEach(() => {
  disposeWarmPiSubprocess()
})

describe('POO-438 warm Pi subprocess pool', () => {
  it('a matching fingerprint hands the child over exactly once and clears the slot', async () => {
    const child = prewarmPiSubprocess(BASE_SPEC)
    expect(child).not.toBeNull()
    expect(hasWarmPiSubprocess(BASE_SPEC)).toBe(true)

    const adopted = acquirePiSubprocess(BASE_SPEC)
    expect(adopted).toBe(child)
    // Exactly-once: the slot is empty after the handover.
    expect(acquirePiSubprocess(BASE_SPEC)).toBeNull()
    expect(hasWarmPiSubprocess(BASE_SPEC)).toBe(false)

    adopted!.kill()
    await waitForCondition(() => isExited(adopted!), 'adopted child exit')
  })

  it('a fingerprint mismatch returns null and KEEPS the warm child for its own profile', async () => {
    const child = prewarmPiSubprocess(BASE_SPEC)
    expect(child).not.toBeNull()

    // Different env → different fingerprint → no handover.
    expect(acquirePiSubprocess(specWith({ env: { POLO_AI_DEBUG: '0', POLO_PROXY: 'http://other' } }))).toBeNull()
    // Different profile → different fingerprint → no handover.
    expect(acquirePiSubprocess(specWith({ profile: 'custom-endpoint' }))).toBeNull()
    // Different args → different fingerprint → no handover.
    expect(acquirePiSubprocess(specWith({ args: ['-e', 'process.stdin.resume(); //other'] }))).toBeNull()

    // The warm child is still in the slot and claimable by its own shape.
    expect(hasWarmPiSubprocess(BASE_SPEC)).toBe(true)
    expect(acquirePiSubprocess(BASE_SPEC)).toBe(child)
    child!.kill()
  })

  it('a session-specific env entry (POLO_AI_SESSION_DIR) never splits the fingerprint', () => {
    const withSessionDir = specWith({ env: { ...BASE_SPEC.env, POLO_AI_SESSION_DIR: '/tmp/session-a' } })
    expect(computeWarmPiFingerprint(withSessionDir)).toBe(computeWarmPiFingerprint(BASE_SPEC))
    expect(computeWarmPiFingerprint(specWith({ env: { ...BASE_SPEC.env, POLO_PROXY: 'http://changed' } })))
      .not.toBe(computeWarmPiFingerprint(BASE_SPEC))
  })

  // POO-438 review pin P1 (kills mutation M4): the fingerprint is sensitive
  // to EVERY behaviour-bearing env key — proxy, AWS credential material,
  // CA bundle, debug flag — in all three directions (added / removed /
  // changed). Only POLO_AI_SESSION_DIR (session-specific) is exempt.
  it('fingerprint splits on every behaviour-bearing env key (proxy / credentials / CA / config)', () => {
    const base = computeWarmPiFingerprint(BASE_SPEC)
    const withKey = (key: string, value: string): string =>
      computeWarmPiFingerprint(specWith({ env: { ...BASE_SPEC.env, [key]: value } }))
    const changed = (key: string, value: string): string =>
      computeWarmPiFingerprint(specWith({ env: { ...BASE_SPEC.env, [key]: value } }))

    for (const [key, value] of [
      ['HTTPS_PROXY', 'http://proxy-unit:8080'],
      ['AWS_ACCESS_KEY_ID', 'AKIAUNIT'],
      ['AWS_SESSION_TOKEN', 'unit-token'],
      ['NODE_EXTRA_CA_CERTS', '/tmp/unit-ca.pem'],
      ['POLO_AI_DEBUG', '1'],
    ] as const) {
      // added
      expect(withKey(key, value)).not.toBe(base)
      // changed from an existing value (POLO_AI_DEBUG exists in BASE_SPEC)
      expect(changed(key, `${value}-x`)).not.toBe(base)
    }

    // removed: a baseline key disappearing also splits the fingerprint.
    const withoutProxy = computeWarmPiFingerprint(specWith({
      env: Object.fromEntries(Object.entries(BASE_SPEC.env).filter(([k]) => k !== 'POLO_PROXY')),
    }))
    expect(withoutProxy).not.toBe(base)

    // ...and POLO_AI_SESSION_DIR remains the ONLY exempt key.
    expect(computeWarmPiFingerprint(specWith({ env: { ...BASE_SPEC.env, POLO_AI_SESSION_DIR: '/tmp/other' } }))).toBe(base)
  })

  // POO-438 review pin P2 (kills mutation M6b): the TTL timer is CANCELLED
  // at handover — an adopted child must not be killed by the prewarm's own
  // expiry, and the slot must stay empty afterwards.
  it('an ADOPTED child outlives the prewarm TTL (the timer is cancelled at handover)', async () => {
    const child = prewarmPiSubprocess(BASE_SPEC, { ttlMs: 60 })
    expect(child).not.toBeNull()

    const adopted = acquirePiSubprocess(BASE_SPEC)
    expect(adopted).toBe(child)

    // Well past the (shrunken) TTL: the adopted child is still alive...
    await new Promise(resolve => setTimeout(resolve, 250))
    expect(isExited(adopted!)).toBe(false)
    // ...and the slot is empty (the handover cleared it; nothing was
    // re-armed to kill the adopted child).
    expect(hasWarmPiSubprocess(BASE_SPEC)).toBe(false)
    expect(acquirePiSubprocess(BASE_SPEC)).toBeNull()

    adopted!.kill()
    await waitForCondition(() => isExited(adopted!), 'adopted child cleanup exit')
  })

  // POO-438 (review low + nit): cwd is part of the spec, drives the actual
  // spawn cwd, and splits the fingerprint.
  it('a different cwd splits the fingerprint (Bun loads .env from the startup cwd)', () => {
    const other = computeWarmPiFingerprint(specWith({ cwd: join(tmpdir(), 'other-project') }))
    expect(other).not.toBe(computeWarmPiFingerprint(BASE_SPEC))
  })

  it('the warm child actually starts in spec.cwd', async () => {
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'pool-cwd-')))
    const probeFile = join(scratch, 'cwd.txt')
    const spec = specWith({
      args: ['-e', 'require("node:fs").writeFileSync(process.env.POOL_CWD_PROBE, process.cwd())'],
      env: { ...BASE_SPEC.env, POOL_CWD_PROBE: probeFile },
      cwd: scratch,
    })
    const child = prewarmPiSubprocess(spec)
    expect(child).not.toBeNull()
    await waitForCondition(() => existsSync(probeFile), 'cwd probe file')
    expect(readFileSync(probeFile, 'utf-8')).toBe(scratch)
    disposeWarmPiSubprocess()
    await waitForCondition(() => isExited(child!), 'cwd probe child exit')
  })

  // POO-438 (kills mutation M15, observable now that the dead-child branch
  // in acquire is gone): after a warm child exits ON ITS OWN, the slot is
  // CLEARED — acquire must return null, never the dead child.
  it('a self-exited warm child leaves an EMPTY slot (acquire returns null)', async () => {
    const dyingSpec = specWith({ args: ['-e', 'process.exit(0)'] })
    const dying = prewarmPiSubprocess(dyingSpec)
    expect(dying).not.toBeNull()
    await waitForCondition(() => isExited(dying!), 'warm child self-exit')

    expect(acquirePiSubprocess(dyingSpec)).toBeNull()
    expect(hasWarmPiSubprocess(dyingSpec)).toBe(false)
    // The freed slot accepts a fresh prewarm.
    const replacement = prewarmPiSubprocess(BASE_SPEC)
    expect(replacement).not.toBeNull()
    replacement!.kill()
  })

  // POO-438 (kills mutation M14): the TTL timer must never hold the host
  // loop open — pinned through the module's ForTests probe. (A process-level
  // probe cannot see this: while the warm child lives, its stdio pipes keep
  // the loop alive regardless of the timer's ref state.)
  it('the slot\'s TTL timer is unref\'d (never holds the loop open)', () => {
    const child = prewarmPiSubprocess(BASE_SPEC)
    expect(child).not.toBeNull()
    expect(warmPiSlotTtlTimerIsUnrefForTests()).toBe(true)
    disposeWarmPiSubprocess()
    expect(warmPiSlotTtlTimerIsUnrefForTests()).toBeNull()
  })

  it('an exited warm child returns null and frees the slot', async () => {
    const dying = prewarmPiSubprocess(specWith({ args: ['-e', 'process.exit(0)'] }))
    expect(dying).not.toBeNull()
    await waitForCondition(() => isExited(dying!), 'warm child self-exit')

    expect(acquirePiSubprocess(specWith({ args: ['-e', 'process.exit(0)'] }))).toBeNull()
    // The slot was freed by the dead child, so a fresh prewarm is possible.
    const replacement = prewarmPiSubprocess(BASE_SPEC)
    expect(replacement).not.toBeNull()
    replacement!.kill()
  })

  it('TTL expiry disposes the warm child', async () => {
    const child = prewarmPiSubprocess(BASE_SPEC, { ttlMs: 50 })
    expect(child).not.toBeNull()
    await waitForCondition(() => isExited(child!), 'TTL-disposed child exit')
    expect(hasWarmPiSubprocess(BASE_SPEC)).toBe(false)
    expect(acquirePiSubprocess(BASE_SPEC)).toBeNull()
  })

  it('disposeWarmPiSubprocess() kills the warm child', async () => {
    const child = prewarmPiSubprocess(BASE_SPEC)
    expect(child).not.toBeNull()
    disposeWarmPiSubprocess()
    await waitForCondition(() => isExited(child!), 'disposed child exit')
    expect(isExited(child!)).toBe(true)
    // Idempotent.
    expect(() => disposeWarmPiSubprocess()).not.toThrow()
  })

  it('an adopted child still speaks the JSONL handshake: a trivial init over stdin is answered on stdout', async () => {
    // The adopter contract: the prewarmed child behaves like a fresh spawn —
    // alive, stdio pipes unowned, and it responds to a line on stdin. A
    // trivial echo script stands in for the pi server's init→ready reply so
    // this stays a real subprocess round trip without booting the full
    // agent server.
    const echoSpec = specWith({
      args: ['-e', [
        'const rl = require("node:readline").createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  const msg = JSON.parse(line);',
        '  if (msg.type === "init") {',
        '    process.stdout.write(JSON.stringify({ type: "ready", sessionId: msg.sessionId }) + "\\n");',
        '  }',
        '});',
      ].join('')],
    })
    const child = prewarmPiSubprocess(echoSpec)
    expect(child).not.toBeNull()

    const adopted = acquirePiSubprocess(echoSpec)
    expect(adopted).toBe(child)

    const readyLine = new Promise<string>((resolve, reject) => {
      adopted!.stdout!.setEncoding('utf8')
      adopted!.stdout!.on('data', (chunk: string) => {
        for (const line of chunk.split('\n')) {
          if (line.trim()) resolve(line)
        }
      })
      adopted!.once('exit', code => reject(new Error(`adopted child exited early (${code})`)))
    })
    adopted!.stdin!.write(JSON.stringify({ type: 'init', sessionId: 'warm-unit' }) + '\n')

    const reply = JSON.parse(await readyLine) as { type: string; sessionId: string }
    expect(reply.type).toBe('ready')
    expect(reply.sessionId).toBe('warm-unit')
    adopted!.kill()
  })
})
