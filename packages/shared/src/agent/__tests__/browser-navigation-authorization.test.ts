import { describe, expect, it, mock } from 'bun:test'
import { BrowserActionAuthorization, browserActionDigest, type BrowserActionConfirmation, type BrowserActionFacts, type BrowserActionScope } from '../browser-action-authorization'
import type { BrowserActionMain } from '@polo-ai/core/types'
import { defaultBrowserPolicy } from '../../admin/browser-policy-contract'

function setup(name: string, formText = '', href = '') {
  const scope: BrowserActionScope = { accountId: 'a', productSpaceId: '11111111-1111-4111-8111-111111111111', sessionId: 's', generation: 1 }
  const facts: BrowserActionFacts = { browserId: 'browser1', documentId: 'guide:loader1', url: 'https://example.test/guide', frameUrl: 'https://example.test/guide', connected: true, tag: 'body', role: '', name, href, inputType: '', formText, fields: {}, hasInlineMutation: false }
  const policy = { productSpaceId: scope.productSpaceId, configVersion: '1', policy: defaultBrowserPolicy(), policyDigest: '' }
  const confirm = mock(() => {})
  const dispatch = mock(async () => 'navigated')
  const authorization = new BrowserActionAuthorization({ scope: () => scope, assertCurrent: () => {}, facts: async () => facts, policy: async () => { policy.policyDigest = browserActionDigest(policy.policy); return policy }, userMessages: () => [{ id: 'human', text: '打开帮助页面' }], confirm })
  return { authorization, policy, dispatch, confirm, scope }
}

  /** POO-400: a blocked EXTERNAL action presents the confirmation card. Waits
   *  for the card, asserts its variant and main sentence, then denies. */
  async function expectExternalCard(f: ReturnType<typeof setup>, command: string[], main: BrowserActionMain) {
    const run = f.authorization.perform(command, f.dispatch)
    for (let i = 0; i < 50 && f.confirm.mock.calls.length === 0; i++) await new Promise(r => setTimeout(r, 1))
    expect(f.dispatch).not.toHaveBeenCalled()
    const request = (f.confirm.mock.calls as unknown as BrowserActionConfirmation[][])[0]![0]!
    expect(request.browserAction.card?.variant).toBe('external')
    expect(request.browserAction.card?.main).toEqual(main)
    expect(f.authorization.resolve(request.requestId, f.scope, { allowed: false, actionDigest: request.actionDigest })).toBe(true)
    await expect(run).rejects.toThrow('denied')
  }

describe('navigate uses its destination, not unrelated current-page text', () => {
  for (const [name, form, href] of [
    ['未提交输入', '', ''],
    ['支付订单', '提交支付表单', ''],
    ['确认', '', 'https://example.test/checkout'],
    ['publish controls on this page', '', ''],
  ]) it('allows safe navigation despite current focused/body text: ' + name, async () => {
    const f = setup(name!, form!, href!)
    f.policy.policy.dangerousWords.push('publish')
    expect(await f.authorization.perform(['navigate', 'https://example.test/help'], f.dispatch)).toBe('navigated')
    expect(f.dispatch).toHaveBeenCalledTimes(1)
    expect(f.confirm).not.toHaveBeenCalled()
  })
  for (const target of ['https://example.test/checkout', 'https://example.test/pay', 'https://example.test/?action=pay']) it('presents a confirmation card for a consequential destination: ' + target, async () => {
    // POO-400 rule 2: the consequential destination is still blocked, but on
    // an external page it now asks the user instead of hard-failing (rule 4).
    const f = setup('打开帮助')
    await expectExternalCard(f, ['navigate', target], { key: 'navigate', url: target })
  })
  it('presents a confirmation card for a destination matching configured dangerousWords', async () => {
    const f = setup('普通介绍')
    f.policy.policy.dangerousWords.push('publish')
    await expectExternalCard(f, ['navigate', 'https://example.test/publish'], { key: 'navigate', url: 'https://example.test/publish' })
  })
  for (const command of [['back'], ['forward'], ['evaluate', 'window.writes++']] as const) it('presents a confirmation card for opaque history or evaluation: ' + command[0], async () => {
    const f = setup('未提交输入', '支付表单')
    await expectExternalCard(f, [...command], { key: command[0] })
  })
})
