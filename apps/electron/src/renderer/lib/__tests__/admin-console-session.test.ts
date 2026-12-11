import { describe, expect, it } from 'bun:test'
import {
  AdminConsoleCreationTracker,
  AdminConsoleRejectionMemory,
  ADMIN_CONSOLE_PROBE_SCRIPT,
  adminConsoleLoginPathForSide,
  classifyAdminConsoleProbe,
  consoleHandoffCapabilityForTarget,
  isValidAdminConsoleLanding,
  markAdminConsoleClickOrigin,
  parseAdminConsoleProbeSnapshot,
  wasAdminConsoleClickRecent,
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

describe('AdminConsoleCreationTracker (决定 4)', () => {
  it('arms on the create page and fires on the jump to a fresh enterprise id', () => {
    const tracker = new AdminConsoleCreationTracker()
    expect(tracker.notePath('/enterprise/create', ['personal']))
      .toEqual({ createdId: null, leftCreatePage: false })
    expect(tracker.notePath('/enterprise/org-new/overview', ['personal']))
      .toEqual({ createdId: 'org-new', leftCreatePage: true })
  })

  it('judges against the pre-jump space list captured on the create page', () => {
    const tracker = new AdminConsoleCreationTracker()
    tracker.notePath('/enterprise/create', ['personal', 'org-known'])
    // A read landing mid-jump updated the visible list; the tracker still
    // judges against the snapshot taken while the guest sat on the create
    // page, so the fresh id is reported even though it is now in the list.
    expect(tracker.notePath('/enterprise/org-fresh/overview', ['personal', 'org-known', 'org-fresh']).createdId)
      .toBe('org-fresh')
    expect(tracker.notePath('/enterprise/org-known/overview', ['personal']).createdId)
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
})

describe('click-origin registry', () => {
  it('answers recent only for a marked (account, kind) pair within the window', () => {
    expect(wasAdminConsoleClickRecent('account-z', 'creator-center')).toBe(false)
    markAdminConsoleClickOrigin('account-z', 'creator-center')
    expect(wasAdminConsoleClickRecent('account-z', 'creator-center')).toBe(true)
    expect(wasAdminConsoleClickRecent('account-z', 'enterprise-console')).toBe(false)
  })
})
