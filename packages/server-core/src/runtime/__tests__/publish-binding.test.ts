import { describe, expect, test } from 'bun:test'
import { issuePublishTicket, setPublishTicketIssuer } from '../publish-binding'

describe('publish ticket transport (POO-229)', () => {
  test('without an installed owner no ticket can be issued', async () => {
    setPublishTicketIssuer(null)
    expect(await issuePublishTicket('account-a')).toEqual({ ok: false, reason: 'session_unavailable' })
  })

  test('passes the account through and returns the owner outcome untouched', async () => {
    const asked: string[] = []
    setPublishTicketIssuer({ issue: async accountId => { asked.push(accountId); return { ok: true, ticket: 'A'.repeat(43) } } })
    expect(await issuePublishTicket('account-a')).toEqual({ ok: true, ticket: 'A'.repeat(43) })
    setPublishTicketIssuer({ issue: async () => ({ ok: false, reason: 'session_unavailable' }) })
    expect(await issuePublishTicket('account-b')).toEqual({ ok: false, reason: 'session_unavailable' })
    setPublishTicketIssuer({ issue: async () => ({ ok: false, reason: 'failed', errorCode: 'FORBIDDEN' }) })
    expect(await issuePublishTicket('account-c')).toEqual({ ok: false, reason: 'failed', errorCode: 'FORBIDDEN' })
    expect(asked).toEqual(['account-a'])
  })

  test('an owner that throws yields a failed issue and drops the error text', async () => {
    setPublishTicketIssuer({ issue: async () => { throw new Error('Bearer secret-token at /Users/someone/path') } })
    const outcome = await issuePublishTicket('account-a')
    expect(outcome).toEqual({ ok: false, reason: 'failed', errorCode: 'LOCAL_ERROR' })
    expect(JSON.stringify(outcome)).not.toContain('secret-token')
  })
})
