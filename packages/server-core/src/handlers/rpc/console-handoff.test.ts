import { describe, it, expect } from 'bun:test'
import {
  AdminConsoleHandoffRpcInputSchema,
  consoleHandoffUrl,
  isValidConsoleHandoffLanding,
} from './console-handoff'

/**
 * POO-326 (contract C6 + 接口约定): the landing path is the server-advertised
 * handoff route reused to assemble the browser destination. server-core
 * validates it with the same rule the renderer and the Main-process gate
 * apply — single leading `/`, starts with `/console/handoff` followed by end
 * of string or `/`, no query, no fragment, no backslash — and refuses to call
 * the admin backend when the rule does not hold.
 */
describe('isValidConsoleHandoffLanding', () => {
  it.each([
    '/console/handoff',
    '/console/handoff/',
  ])('accepts %s', (landing) => {
    expect(isValidConsoleHandoffLanding(landing)).toBe(true)
  })

  it.each([
    ['protocol-relative', '//console/handoff'],
    ['missing leading slash', 'console/handoff'],
    ['empty', ''],
    ['query', '/console/handoff?ticket=x'],
    ['fragment', '/console/handoff#ticket=x'],
    ['backslash', '/console/handoff\\evil'],
    ['prefix without boundary', '/console/handoff-evil'],
    ['prefix not at start', '/enterprise/console/handoff'],
    ['different route', '/console/handoff-extras/..'],
    // POO-326 review 建议5: dot segments in any spelling climb out of the
    // landing prefix after URL normalization — rejected before the ticket
    // is ever minted.
    ['literal dot segment', '/console/handoff/../pay/handoff'],
    ['single-encoded dot segment', '/console/handoff/%2e%2e/pay/handoff'],
    ['single-encoded upper case', '/console/handoff/%2E%2E/pay/handoff'],
    ['double-encoded dot segment', '/console/handoff/%252e%252e/pay/handoff'],
    ['encoded current segment', '/console/handoff/%2e/pay'],
    ['undecodable escaping', '/console/handoff/%zz'],
    // POO-326 r2 review: WHATWG parsing strips TAB/LF/CR before dot-segment
    // normalization, so these reach the guest as `/console/pay/handoff`.
    ['tab-disguised dot segment', '/console/handoff/\t../pay/handoff'],
    ['newline-disguised dot segment', '/console/handoff/\n../pay/handoff'],
    ['carriage-return-disguised dot segment', '/console/handoff/\r../pay/handoff'],
    // A 5-layer-encoded dot segment exceeds the 4-round decode budget: the
    // residual `%` after the loop fails closed.
    ['five-layer-encoded dot segment', '/console/handoff/%252525252e%252525252e/pay/handoff'],
  ] as const)('rejects %s (%s)', (_name, landing) => {
    expect(isValidConsoleHandoffLanding(landing)).toBe(false)
  })

  it('rejects a landing path that starts with the prefix but continues without a slash', () => {
    expect(isValidConsoleHandoffLanding('/console/handoffx')).toBe(false)
  })

  it('fails closed on a legit single-encoded `%` path too (intentional; never advertised by the backend)', () => {
    // A landing that honestly carries one literal `%` would decode to a bare
    // `%` and then throw — already hostile per the throw branch. The backend
    // advertises `/console/handoff` verbatim, so nothing legitimate is lost;
    // the fail-closed direction is deliberate (contract C6: the client uses
    // the server-provided landing unmodified).
    expect(isValidConsoleHandoffLanding('/console/handoff/a%25b')).toBe(false)
  })
})

describe('consoleHandoffUrl', () => {
  const ticket = {
    ticket: 'A'.repeat(43),
    expiresAt: '2026-12-11T12:01:00.000Z',
    accountId: 'account-a',
    target: 'enterprise' as const,
  }

  it('builds origin + landing with the ticket only in the fragment', () => {
    const url = consoleHandoffUrl('https://admin.example.com', '/console/handoff', ticket)
    expect(url).toBe('https://admin.example.com/console/handoff#ticket=' + 'A'.repeat(43))
    expect(url.includes('?')).toBe(false)
  })

  it('percent-encodes the ticket inside the fragment', () => {
    const weird = { ...ticket, ticket: 'a'.repeat(41) + '_-1' }
    const url = consoleHandoffUrl('https://admin.example.com', '/console/handoff', weird)
    expect(url.endsWith('#ticket=' + encodeURIComponent(weird.ticket))).toBe(true)
  })

  it('refuses a landing that fails the shared rule', () => {
    expect(() => consoleHandoffUrl('https://admin.example.com', '/console/handoff?x=1', ticket)).toThrow('invalid_console_handoff_landing')
    expect(() => consoleHandoffUrl('https://admin.example.com', '/pay/handoff', ticket)).toThrow('invalid_console_handoff_landing')
  })

  it('applies the same origin discipline as the payment handoff', () => {
    // http off-loopback is refused: a plaintext handoff page leaks the ticket
    // from location.hash to a man-in-the-middle.
    expect(() => consoleHandoffUrl('http://admin.example.com', '/console/handoff', ticket)).toThrow('invalid_admin_origin')
    // credentialed origin is refused.
    expect(() => consoleHandoffUrl('https://user:pass@admin.example.com', '/console/handoff', ticket)).toThrow()
    // http loopback (development) is allowed.
    expect(consoleHandoffUrl('http://127.0.0.1:8443', '/console/handoff', ticket))
      .toBe('http://127.0.0.1:8443/console/handoff#ticket=' + 'A'.repeat(43))
  })
})

describe('AdminConsoleHandoffRpcInputSchema', () => {
  it('parses { target, landing } strictly', () => {
    expect(AdminConsoleHandoffRpcInputSchema.parse({ target: 'creator', landing: '/console/handoff' }))
      .toEqual({ target: 'creator', landing: '/console/handoff' })
  })

  it.each([
    ['missing landing', { target: 'enterprise' }],
    ['missing target', { landing: '/console/handoff' }],
    ['unknown target', { target: 'workspace', landing: '/console/handoff' }],
    ['extra field', { target: 'enterprise', landing: '/console/handoff', url: 'https://x' }],
    ['empty landing', { target: 'enterprise', landing: '' }],
  ] as const)('rejects %s', (_name, input) => {
    expect(AdminConsoleHandoffRpcInputSchema.safeParse(input).success).toBe(false)
  })
})
