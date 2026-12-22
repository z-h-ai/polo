import { describe, test, expect } from 'bun:test'
import { getAllChannelValues, RPC_CHANNELS } from '../channels'
import { LOCAL_ONLY_CHANNELS, REMOTE_ELIGIBLE_CHANNELS, isLocalOnly } from '../routing'

describe('channel routing exhaustiveness', () => {
  const all = getAllChannelValues()

  test('every channel is classified exactly once', () => {
    for (const ch of all) {
      const inLocal = LOCAL_ONLY_CHANNELS.has(ch)
      const inRemote = REMOTE_ELIGIBLE_CHANNELS.has(ch)

      if (!inLocal && !inRemote) {
        throw new Error(`Channel "${ch}" is not classified in LOCAL_ONLY or REMOTE_ELIGIBLE. Add it to one set in routing.ts.`)
      }
      if (inLocal && inRemote) {
        throw new Error(`Channel "${ch}" is in BOTH LOCAL_ONLY and REMOTE_ELIGIBLE. It must be in exactly one.`)
      }
    }
  })

  test('no extra channels in LOCAL_ONLY', () => {
    for (const ch of LOCAL_ONLY_CHANNELS) {
      expect(all).toContain(ch)
    }
  })

  test('no extra channels in REMOTE_ELIGIBLE', () => {
    for (const ch of REMOTE_ELIGIBLE_CHANNELS) {
      expect(all).toContain(ch)
    }
  })

  test('sets are non-empty', () => {
    expect(LOCAL_ONLY_CHANNELS.size).toBeGreaterThan(0)
    expect(REMOTE_ELIGIBLE_CHANNELS.size).toBeGreaterThan(0)
  })

  test('total classified equals total channels', () => {
    expect(LOCAL_ONLY_CHANNELS.size + REMOTE_ELIGIBLE_CHANNELS.size).toBe(all.length)
  })
})

describe('channel routing behavior', () => {
  test('LOCAL_ONLY and REMOTE_ELIGIBLE have zero intersection', () => {
    const intersection: string[] = []
    for (const ch of LOCAL_ONLY_CHANNELS) {
      if (REMOTE_ELIGIBLE_CHANNELS.has(ch)) {
        intersection.push(ch)
      }
    }
    expect(intersection).toEqual([])
  })

  test('all server:* channels are REMOTE_ELIGIBLE', () => {
    const serverChannels = Object.values(RPC_CHANNELS.server)
    expect(serverChannels.length).toBeGreaterThan(0)

    for (const ch of serverChannels) {
      expect(REMOTE_ELIGIBLE_CHANNELS.has(ch)).toBe(true)
    }
  })

  test('no LOCAL_ONLY channel starts with server:', () => {
    for (const ch of LOCAL_ONLY_CHANNELS) {
      if (ch.startsWith('server:')) {
        throw new Error(`server:* channel "${ch}" must be REMOTE_ELIGIBLE, not LOCAL_ONLY`)
      }
    }
  })

  test('device-local launcher and organization preferences stay local', () => {
    const deviceLocalPreferences = [
      RPC_CHANNELS.preferences.GET_HOME_RECENT_APPS,
      RPC_CHANNELS.preferences.SET_HOME_RECENT_APPS,
      RPC_CHANNELS.preferences.GET_ORGANIZATION_CONTEXT_STORAGE,
      RPC_CHANNELS.preferences.UPDATE_ORGANIZATION_CONTEXT_STORAGE,
    ]
    for (const channel of deviceLocalPreferences) {
      expect(LOCAL_ONLY_CHANNELS.has(channel)).toBe(true)
      expect(REMOTE_ELIGIBLE_CHANNELS.has(channel)).toBe(false)
    }
  })

  test('keeps authenticated Creator App publication explicitly local', () => {
    expect(LOCAL_ONLY_CHANNELS.has(RPC_CHANNELS.admin.PUBLISH_CREATOR_APP)).toBe(true)
    expect(REMOTE_ELIGIBLE_CHANNELS.has(RPC_CHANNELS.admin.PUBLISH_CREATOR_APP)).toBe(false)
  })

  test('keeps payment-center entry/theme channels local (POO-259)', () => {
    // Both act on the local Electron session's partition cookies
    // (`organization_session` read / `polo_theme` write) — never proxied.
    for (const channel of [
      RPC_CHANNELS.paymentCenter.RESOLVE_ENTRY,
      RPC_CHANNELS.paymentCenter.SET_THEME,
    ]) {
      expect(LOCAL_ONLY_CHANNELS.has(channel)).toBe(true)
      expect(REMOTE_ELIGIBLE_CHANNELS.has(channel)).toBe(false)
    }
  })

  test('browserArea control-changed reaches a REMOTE workspace (POO-265 U3a r1 M4)', () => {
    // The control-mode mirror is PUSHED by the SessionManager on the server
    // that OWNS the session. `isLocalOnly` is the decision point both
    // RoutedClient.on() (which client the renderer's subscription lands on)
    // and RoutedClient.invoke() consult: LOCAL_ONLY would pin it to the
    // embedded local server and remote-workspace renderers would never
    // receive the takeover / stop. Same class as sessions.CANCEL / EVENT.
    const channel = RPC_CHANNELS.browserArea.CONTROL_CHANGED
    expect(REMOTE_ELIGIBLE_CHANNELS.has(channel)).toBe(true)
    expect(LOCAL_ONLY_CHANNELS.has(channel)).toBe(false)
    expect(isLocalOnly(channel)).toBe(false)
  })

  test('the compute-selection warm-up routes to the workspace owner like sessions.CREATE (POO-415)', () => {
    // The prefetch runs the SAME scoped resolver the first sessions.CREATE
    // runs, so it must land on the same server the create will — pinning it
    // REMOTE_ELIGIBLE keeps the warmed cache the one the create actually
    // reads (an unclassified channel would silently fall through to the
    // workspace client anyway; this pins the decision explicitly).
    const channel = RPC_CHANNELS.admin.PREFETCH_COMPUTE_SELECTION
    expect(REMOTE_ELIGIBLE_CHANNELS.has(channel)).toBe(true)
    expect(LOCAL_ONLY_CHANNELS.has(channel)).toBe(false)
    expect(isLocalOnly(channel)).toBe(false)
    expect(REMOTE_ELIGIBLE_CHANNELS.has(RPC_CHANNELS.sessions.CREATE)).toBe(true)
  })

  test('the assistant subprocess prewarm routes to the workspace owner like sessions.CREATE (POO-438)', () => {
    // The prewarmed subprocess must be spawned on the SAME server the first
    // sessions.CREATE and the agent spawn will run on — a warm child on any
    // other machine would never match the send-time fingerprint. Same class
    // as CREATE (and the compute-selection warm-up above).
    const channel = RPC_CHANNELS.sessions.PREWARM_AGENT
    expect(REMOTE_ELIGIBLE_CHANNELS.has(channel)).toBe(true)
    expect(LOCAL_ONLY_CHANNELS.has(channel)).toBe(false)
    expect(isLocalOnly(channel)).toBe(false)
  })
})
