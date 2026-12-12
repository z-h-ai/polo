import { describe, it, expect } from 'bun:test'
import { AdminEntriesResponseSchema, ConsoleHandoffTicketSchema } from '../schemas'

/**
 * POO-326 (contract C6): the admin-entries response must keep parsing when
 * the two additive capability fields are missing or malformed — each falls
 * back to "not supported" independently, and neither may fail the whole read
 * or take the other entry's gate down with it. Core gate fields stay strict.
 */
describe('AdminEntriesResponseSchema tolerance', () => {
  const validBase = {
    enterprise: { visible: true, entry: '/enterprise/org-a/members', canCreate: false },
    creator: { visible: false, qualification: 'active', entry: '/creator-center' },
    consoleHandoff: { landing: '/console/handoff', targets: ['enterprise', 'creator'] },
  }

  it('parses the full upgraded payload including canCreate and consoleHandoff', () => {
    const parsed = AdminEntriesResponseSchema.parse(validBase)
    expect(parsed.enterprise.canCreate).toBe(false)
    expect(parsed.consoleHandoff).toEqual({ landing: '/console/handoff', targets: ['enterprise', 'creator'] })
  })

  it('parses the not-upgraded payload (both capability fields absent)', () => {
    const parsed = AdminEntriesResponseSchema.parse({
      enterprise: { visible: true, entry: '/enterprise/org-a/members' },
      creator: { visible: false, entry: '/creator-workbench/login' },
    })
    expect(parsed.enterprise.canCreate).toBeUndefined()
    expect(parsed.consoleHandoff).toBeUndefined()
  })

  it.each([
    ['canCreate of a wrong type', { ...validBase, enterprise: { ...validBase.enterprise, canCreate: 'yes' } }],
    ['consoleHandoff not an object', { ...validBase, consoleHandoff: '/console/handoff' }],
    ['landing not a string', { ...validBase, consoleHandoff: { landing: 42, targets: ['enterprise'] } }],
    ['targets not an array', { ...validBase, consoleHandoff: { landing: '/console/handoff', targets: 'enterprise' } }],
    ['targets with unknown values', { ...validBase, consoleHandoff: { landing: '/console/handoff', targets: ['enterprise', 'somewhere_new'] } }],
  ])('keeps the response parseable with a malformed capability field (%s) — the consumer downgrades it', (_name, payload) => {
    const parsed = AdminEntriesResponseSchema.parse(payload)
    // canCreate normalizes to undefined (gate `=== true` reads false);
    // consoleHandoff reaches the consumer unvalidated for its capability
    // judgment, which treats malformed exactly like missing.
    expect(parsed.enterprise.visible).toBe(true)
    expect(parsed.creator.entry).toBe('/creator-center')
  })

  it('normalizes a malformed canCreate to undefined instead of failing the read', () => {
    const parsed = AdminEntriesResponseSchema.parse({
      ...validBase,
      enterprise: { ...validBase.enterprise, canCreate: 'yes' },
    })
    expect(parsed.enterprise.canCreate).toBeUndefined()
  })

  it('passes consoleHandoff through unvalidated for the consumer’s capability judgment', () => {
    const parsed = AdminEntriesResponseSchema.parse({
      ...validBase,
      consoleHandoff: { landing: '/console/handoff', targets: ['enterprise', 'somewhere_new'] },
    })
    // Membership against known targets is decided by the renderer capability
    // judgment (per-target fallback) and re-checked server-side; the schema
    // deliberately does not freeze the wire vocabulary.
    expect(parsed.consoleHandoff).toEqual({ landing: '/console/handoff', targets: ['enterprise', 'somewhere_new'] })
  })

  it.each([
    ['creator.visible missing', { ...validBase, creator: { qualification: 'active', entry: '/creator-center' } }],
    ['enterprise.entry missing', { ...validBase, enterprise: { visible: true, canCreate: true } }],
    ['creator.entry wrong type', { ...validBase, creator: { visible: true, entry: 7 } }],
  ])('fails closed on a malformed core gate field (%s)', (_name, payload) => {
    expect(AdminEntriesResponseSchema.safeParse(payload).success).toBe(false)
  })
})

/**
 * POO-326 (contract C1): the console handoff ticket is the payment ticket's
 * sibling — strict four fields, base64url ticket, ISO datetime, entity ids,
 * and `target` instead of a ProductSpace. Extra fields fail closed.
 */
describe('ConsoleHandoffTicketSchema strictness', () => {
  const ticketBase = {
    ticket: 'A'.repeat(43),
    expiresAt: '2026-12-11T12:01:00.000Z',
    accountId: 'account-a',
    target: 'enterprise' as const,
  }

  it('parses the exact four-field ticket', () => {
    expect(ConsoleHandoffTicketSchema.parse(ticketBase)).toEqual(ticketBase)
  })

  it('accepts the creator target', () => {
    expect(ConsoleHandoffTicketSchema.safeParse({ ...ticketBase, target: 'creator' }).success).toBe(true)
  })

  it.each([
    ['extra url field', { ...ticketBase, url: 'https://admin.example.com/console/handoff' }],
    ['wrong target value', { ...ticketBase, target: 'workspace' }],
    ['short ticket', { ...ticketBase, ticket: 'short' }],
    ['missing expiresAt', { ...ticketBase, expiresAt: undefined }],
    ['account mismatch type', { ...ticketBase, accountId: 42 }],
  ])('fails closed on %s', (_name, payload) => {
    expect(ConsoleHandoffTicketSchema.safeParse(payload).success).toBe(false)
  })
})
