import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import {
  AdminConsoleCreationTracker,
  AdminConsoleRejectionMemory,
  ADMIN_CONSOLE_PROBE_SCRIPT,
  adminConsoleLoginPathForSide,
  adminConsoleRejectionMemory,
  classifyAdminConsoleProbe,
  clearAdminConsoleRejectionsForAccount,
  consoleHandoffCapabilityForTarget,
  isValidAdminConsoleLanding,
  markAdminConsoleClickOrigin,
  parseAdminConsoleProbeSnapshot,
  wasAdminConsoleClickRecent,
  __resetAdminConsoleRejectionMemoryForTests,
} from '../admin-console-session'

/** POO-326 U7: the pure console-session logic — classification order, the
 * capability judgment's four degrading inputs, the rejection memory and the
 * creation tracker. */

describe('isValidAdminConsoleLanding', () => {
  it('accepts the landing route with or without the trailing slash', () => {
    expect(isValidAdminConsoleLanding('/console/handoff')).toBe(true)
    expect(isValidAdminConsoleLanding('/console/handoff/')).toBe(true)
  })

  it('rejects the hostile shapes the server rule rejects', () => {
    expect(isValidAdminConsoleLanding('//console/handoff')).toBe(false)
    expect(isValidAdminConsoleLanding('console/handoff')).toBe(false)
    expect(isValidAdminConsoleLanding('/console/handoff?x=1')).toBe(false)
    expect(isValidAdminConsoleLanding('/console/handoff#t')).toBe(false)
    expect(isValidAdminConsoleLanding('/console/handoff\\x')).toBe(false)
    expect(isValidAdminConsoleLanding('/console/handoffx')).toBe(false)
    expect(isValidAdminConsoleLanding('/enterprise/console/handoff')).toBe(false)
    expect(isValidAdminConsoleLanding('')).toBe(false)
  })

  it.each([
    ['literal dot segment', '/console/handoff/../pay/handoff'],
    ['single-encoded dot segment', '/console/handoff/%2e%2e/pay/handoff'],
    ['single-encoded upper case', '/console/handoff/%2E%2E/pay/handoff'],
    ['double-encoded dot segment', '/console/handoff/%252e%252e/pay/handoff'],
    ['encoded current segment', '/console/handoff/%2e/pay'],
    ['undecodable escaping', '/console/handoff/%zz'],
    // POO-326 r2 review: WHATWG parsing strips TAB/LF/CR before dot-segment
    // normalization, so these would reach the guest as `/console/pay/handoff`.
    ['tab-disguised dot segment', '/console/handoff/\t../pay/handoff'],
    ['newline-disguised dot segment', '/console/handoff/\n../pay/handoff'],
    ['carriage-return-disguised dot segment', '/console/handoff/\r../pay/handoff'],
    // A 5-layer-encoded dot segment exceeds the 4-round decode budget: the
    // residual `%` after the loop fails closed.
    ['five-layer-encoded dot segment', '/console/handoff/%252525252e%252525252e/pay/handoff'],
  ] as const)('rejects the dot-segment escape (%s)', (_name, landing) => {
    expect(isValidAdminConsoleLanding(landing)).toBe(false)
  })

  it('fails closed on a legit single-encoded `%` path too (intentional; the backend never advertises one)', () => {
    // A landing honestly carrying one literal `%` decodes to a bare `%` and
    // throws on the next round — already hostile per the throw branch. The
    // backend advertises `/console/handoff` verbatim (contract C6: the
    // client uses the server-provided landing unmodified), so nothing
    // legitimate is lost; the fail-closed direction is deliberate.
    expect(isValidAdminConsoleLanding('/console/handoff/a%25b')).toBe(false)
  })
})

describe('parseAdminConsoleProbeSnapshot', () => {
  it('accepts the exact shape and adds search', () => {
    expect(parseAdminConsoleProbeSnapshot({ expired: false, path: '/x', hash: '', search: '?a=1' }))
      .toEqual({ expired: false, path: '/x', hash: '', search: '?a=1' })
  })

  it('rejects everything that is not the exact shape', () => {
    expect(parseAdminConsoleProbeSnapshot(null)).toBeNull()
    expect(parseAdminConsoleProbeSnapshot({ expired: 'no', path: '/x', hash: '', search: '' })).toBeNull()
    expect(parseAdminConsoleProbeSnapshot({ expired: false, path: '/x', hash: '' })).toBeNull()
  })

  it('the probe script returns expired/path/hash/search and reads the session-state meta', () => {
    expect(ADMIN_CONSOLE_PROBE_SCRIPT).toContain('polo-session-state')
    expect(ADMIN_CONSOLE_PROBE_SCRIPT).toContain('location.search')
  })
})

describe('classifyAdminConsoleProbe (决定 3b order)', () => {
  const ok = { expired: false, path: '/enterprise/org-a/members', hash: '', search: '' }
  const login = { expired: false, path: adminConsoleLoginPathForSide('enterprise'), hash: '', search: '' }
  const loginSignedOut = { ...login, search: '?signedOut=1' }
  const creatorLogin = { expired: false, path: adminConsoleLoginPathForSide('creator'), hash: '', search: '' }
  const landing = { expired: false, path: '/console/handoff', hash: '', search: '' }

  it('hits the expired marker first, whatever the path', () => {
    expect(classifyAdminConsoleProbe({ ...ok, expired: true }, true, 'enterprise')).toBe('expired')
    expect(classifyAdminConsoleProbe({ ...loginSignedOut, expired: true }, false, 'enterprise')).toBe('expired')
  })

  it('treats the login page with signedOut=1 as user-signed-out (never renewed)', () => {
    expect(classifyAdminConsoleProbe(loginSignedOut, false, 'enterprise')).toBe('signed-out')
  })

  it('treats the login page without the flag as expired (marker rendered late)', () => {
    expect(classifyAdminConsoleProbe(login, false, 'enterprise')).toBe('expired')
    expect(classifyAdminConsoleProbe(creatorLogin, false, 'creator')).toBe('expired')
  })

  it('counts the landed-back bare landing as expired only after a real landing', () => {
    expect(classifyAdminConsoleProbe(landing, false, 'enterprise')).toBe('ok')
    expect(classifyAdminConsoleProbe(landing, true, 'enterprise')).toBe('expired')
  })

  it('answers ok for real console pages on both sides', () => {
    expect(classifyAdminConsoleProbe(ok, true, 'enterprise')).toBe('ok')
    expect(classifyAdminConsoleProbe({ ...ok, path: '/creator-center' }, true, 'creator')).toBe('ok')
  })

  it('never classifies a missing snapshot as expired', () => {
    expect(classifyAdminConsoleProbe(null, true, 'enterprise')).toBe('unknown')
  })
})

describe('consoleHandoffCapabilityForTarget (决定 3d four inputs)', () => {
  const full = { landing: '/console/handoff', targets: ['enterprise', 'creator'] }

  it('returns the landing when the field is well-formed and supports the target', () => {
    expect(consoleHandoffCapabilityForTarget(full, 'enterprise')).toEqual({ landing: '/console/handoff' })
    expect(consoleHandoffCapabilityForTarget(full, 'creator')).toEqual({ landing: '/console/handoff' })
  })

  it('treats a missing field as unsupported (backend not upgraded)', () => {
    expect(consoleHandoffCapabilityForTarget(undefined, 'enterprise')).toBeNull()
  })

  it.each([
    ['not an object', '/console/handoff'],
    ['landing not a string', { landing: 42, targets: ['enterprise'] }],
    ['targets not an array', { landing: '/console/handoff', targets: 'enterprise' }],
    ['targets with unknown values', { landing: '/console/handoff', targets: ['enterprise', 'somewhere'] }],
    ['landing failing the path rule', { landing: '/console/handoff?x', targets: ['enterprise', 'creator'] }],
    ['landing with wrong prefix', { landing: '/pay/handoff', targets: ['enterprise', 'creator'] }],
  ])('treats the whole malformed field as missing (%s)', (_name, field) => {
    expect(consoleHandoffCapabilityForTarget(field, 'enterprise')).toBeNull()
    expect(consoleHandoffCapabilityForTarget(field, 'creator')).toBeNull()
  })

  it('drops only the target that is not in the list', () => {
    const field = { landing: '/console/handoff', targets: ['enterprise'] }
    expect(consoleHandoffCapabilityForTarget(field, 'enterprise')).toEqual({ landing: '/console/handoff' })
    expect(consoleHandoffCapabilityForTarget(field, 'creator')).toBeNull()
  })
})

describe('AdminConsoleRejectionMemory (决定 3e)', () => {
  it('remembers per account AND kind, across reads', () => {
    const memory = new AdminConsoleRejectionMemory()
    memory.markRejected('account-a', 'enterprise-console')
    expect(memory.isRejected('account-a', 'enterprise-console')).toBe(true)
    expect(memory.isRejected('account-a', 'create-enterprise')).toBe(false)
    expect(memory.isRejected('account-b', 'enterprise-console')).toBe(false)
  })

  it('clears one pair when the guest leaves the login path, and the whole account on logout', () => {
    const memory = new AdminConsoleRejectionMemory()
    memory.markRejected('account-a', 'enterprise-console')
    memory.markRejected('account-a', 'create-enterprise')
    memory.markRejected('account-b', 'enterprise-console')
    memory.clearFor('account-a', 'enterprise-console')
    expect(memory.isRejected('account-a', 'enterprise-console')).toBe(false)
    expect(memory.isRejected('account-a', 'create-enterprise')).toBe(true)
    memory.clearAccount('account-a')
    expect(memory.isRejected('account-a', 'create-enterprise')).toBe(false)
    expect(memory.isRejected('account-b', 'enterprise-console')).toBe(true)
  })
})

describe('app-level rejection memory (裁决1)', () => {
  beforeEach(() => {
    __resetAdminConsoleRejectionMemoryForTests()
  })

  afterEach(() => {
    __resetAdminConsoleRejectionMemoryForTests()
  })

  it('is a process-wide instance shared by every reader', () => {
    adminConsoleRejectionMemory().markRejected('account-a', 'enterprise-console')
    expect(adminConsoleRejectionMemory().isRejected('account-a', 'enterprise-console')).toBe(true)
    // A DIFFERENT instance (the class, as a per-view ref would construct)
    // does not see it — the app-level singleton is the one the views share.
    expect(new AdminConsoleRejectionMemory().isRejected('account-a', 'enterprise-console')).toBe(false)
  })

  it('survives a closed tab: nothing but the explicit clears lifts it', () => {
    adminConsoleRejectionMemory().markRejected('account-a', 'enterprise-console')
    // ...the view unmounted (tab closed) and a new view opened...
    expect(adminConsoleRejectionMemory().isRejected('account-a', 'enterprise-console')).toBe(true)
    adminConsoleRejectionMemory().clearFor('account-a', 'enterprise-console')
    expect(adminConsoleRejectionMemory().isRejected('account-a', 'enterprise-console')).toBe(false)
  })

  it('an account change clears only the OUTGOING account (裁决1 clearing rule)', () => {
    adminConsoleRejectionMemory().markRejected('account-a', 'enterprise-console')
    adminConsoleRejectionMemory().markRejected('account-b', 'creator-center')
    clearAdminConsoleRejectionsForAccount('account-a')
    expect(adminConsoleRejectionMemory().isRejected('account-a', 'enterprise-console')).toBe(false)
    expect(adminConsoleRejectionMemory().isRejected('account-b', 'creator-center')).toBe(true)
  })
})

describe('AdminConsoleCreationTracker (决定 4)', () => {
  it('arms on the create page and fires on the jump to a fresh enterprise id', () => {
    const tracker = new AdminConsoleCreationTracker()
    expect(tracker.notePath('/enterprise/create', ['personal']))
      .toEqual({ createdId: null, leftCreatePage: false })
    expect(tracker.notePath('/enterprise/org-new/overview', ['personal']))
      .toEqual({ createdId: 'org-new', leftCreatePage: true })
  })

  it('judges against the pre-jump ENTERPRISE-id list captured on the create page (阻塞1)', () => {
    const tracker = new AdminConsoleCreationTracker()
    // The visible list passes its ENTERPRISE ids (Enterprise.id ≠ ProductSpace.id).
    tracker.notePath('/enterprise/create', ['personal-ent', 'org-known'])
    expect(tracker.notePath('/enterprise/org-fresh/overview', ['personal-ent', 'org-known', 'org-fresh']).createdId)
      .toBe('org-fresh')
    expect(tracker.notePath('/enterprise/org-known/overview', ['personal-ent']).createdId)
      .toBeNull()
  })

  it('never fires for static route names or non-enterprise paths', () => {
    const tracker = new AdminConsoleCreationTracker()
    tracker.notePath('/enterprise/create', ['personal'])
    for (const segment of ['login', 'register', 'access', 'recovery', 'create']) {
      expect(tracker.notePath(`/enterprise/${segment}`, ['personal']).createdId).toBeNull()
    }
    expect(tracker.notePath('/creator-center', ['personal']).leftCreatePage).toBe(true)
    expect(tracker.notePath('/creator-center', ['personal']).createdId).toBeNull()
  })

  it('fires only once per id and reset re-arms the create-page visit', () => {
    const tracker = new AdminConsoleCreationTracker()
    tracker.notePath('/enterprise/create', ['personal'])
    expect(tracker.notePath('/enterprise/org-x/overview', ['personal']).createdId).toBe('org-x')
    expect(tracker.notePath('/enterprise/org-x/billing', ['personal']).createdId).toBeNull()
    tracker.reset()
    // After the manual reload the entry resolution starts over: the guest
    // must reach the create page again before any jump counts.
    expect(tracker.notePath('/enterprise/org-y/overview', ['personal']).createdId).toBeNull()
    tracker.notePath('/enterprise/create', ['personal'])
    expect(tracker.notePath('/enterprise/org-y/overview', ['personal']).createdId).toBe('org-y')
  })

  it('reports leftCreatePage ONCE per departure (建议3: rule 08 reads once)', () => {
    const tracker = new AdminConsoleCreationTracker()
    tracker.notePath('/enterprise/create', ['personal'])
    expect(tracker.notePath('/enterprise/org-a/overview', ['personal']).leftCreatePage).toBe(true)
    // Every later navigation of the segment is NOT another departure.
    expect(tracker.notePath('/enterprise/org-a/billing', ['personal']).leftCreatePage).toBe(false)
    expect(tracker.notePath('/creator-center', ['personal']).leftCreatePage).toBe(false)
    // A fresh visit to the create page re-arms the next departure.
    tracker.notePath('/enterprise/create', ['personal'])
    expect(tracker.notePath('/enterprise/org-b/overview', ['personal']).leftCreatePage).toBe(true)
    // reset() (manual reload) re-arms too.
    tracker.reset()
    tracker.notePath('/enterprise/create', ['personal'])
    expect(tracker.notePath('/settings', ['personal']).leftCreatePage).toBe(true)
  })
})

describe('click-origin registry', () => {
  it('answers recent only for a marked (account, kind) pair within the window', () => {
    expect(wasAdminConsoleClickRecent('account-z', 'creator-center')).toBe(false)
    markAdminConsoleClickOrigin('account-z', 'creator-center')
    expect(wasAdminConsoleClickRecent('account-z', 'creator-center')).toBe(true)
    expect(wasAdminConsoleClickRecent('account-z', 'enterprise-console')).toBe(false)
  })
})
