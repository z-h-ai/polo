import { describe, expect, test } from 'bun:test'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { decideChatAccessBanner } from '../chat-access-banner'
import { formatQuotaResetTime } from '../quota-reset-time'
import { isKnownChatBillingErrorText, localizeChatBillingError } from '../chat-billing-error'

// The localization path resolves real keys — initialize the bundled resources
// (synchronous init) exactly like the renderer startup does.
setupI18n()

describe('decideChatAccessBanner (journey #1 classification matrix)', () => {
  test('insufficient credit: owner/personal gets the recharge handoff action', () => {
    const decision = decideChatAccessBanner({ issue: 'insufficient-credit', refreshable: true }, { canOpenPayment: true })
    expect(decision).toMatchObject({
      variant: 'destructive',
      messageKey: 'chat.statusBanner.insufficientCredit',
      action: 'recharge',
      // U2, superseded by POO-177: the second action is now the REAL Admin
      // refresh, offered only when the latch's source lease proves the
      // admin-managed connection. The recharge handoff stays primary.
      secondaryAction: 'recheck-billing',
    })
    expect(decision?.quotaResetAt).toBeUndefined()
  })

  test('insufficient credit: non-owner member gets contact-an-admin copy and NO recharge action', () => {
    const decision = decideChatAccessBanner({ issue: 'insufficient-credit', refreshable: true }, { canOpenPayment: false })
    expect(decision).toMatchObject({
      variant: 'destructive',
      messageKey: 'chat.statusBanner.insufficientCreditMember',
      // The member still gets the refresh — the canonical read is the same
      // self DTO for every role.
      secondaryAction: 'recheck-billing',
    })
    expect(decision?.action).toBeUndefined()
  })

  test('POO-177: an unproven latch source (BYOK 402, unknown attempt) gets NO refresh action', () => {
    for (const status of [
      { issue: 'insufficient-credit' as const },
      { issue: 'insufficient-credit' as const, refreshable: false },
    ]) {
      for (const scope of [{ canOpenPayment: true }, { canOpenPayment: false }]) {
        const decision = decideChatAccessBanner(status, scope)
        expect(decision?.secondaryAction).toBeUndefined()
        // The recharge handoff contract is untouched by the gating.
        expect(decision?.action).toBe(scope.canOpenPayment ? 'recharge' : undefined)
      }
    }
  })

  test('POO-177: the three canonical Admin classes carry their own copy plus the refresh action', () => {
    const cases = [
      ['billing-budget-exhausted', 'chat.statusBanner.billingBudgetExhausted'],
      ['billing-payment-pending', 'chat.statusBanner.billingPaymentPending'],
      ['billing-payer-restricted', 'chat.statusBanner.billingPayerRestricted'],
    ] as const
    for (const [issue, messageKey] of cases) {
      const decision = decideChatAccessBanner({ issue, refreshable: true }, { canOpenPayment: true })
      expect(decision).toMatchObject({
        variant: 'destructive',
        messageKey,
        // A budget is never lifted by recharging in-place: no recharge
        // action on any of the three classes, for any role.
        secondaryAction: 'recheck-billing',
      })
      expect(decision?.action).toBeUndefined()
      expect(decision?.quotaResetAt).toBeUndefined()
      // Member role: same copy, same refresh, still no recharge action.
      const member = decideChatAccessBanner({ issue, refreshable: true }, { canOpenPayment: false })
      expect(member).toMatchObject({ messageKey, secondaryAction: 'recheck-billing' })
      expect(member?.action).toBeUndefined()
    }
  })

  test('insufficient credit never carries a reset promise', () => {
    expect(decideChatAccessBanner({ issue: 'insufficient-credit', quotaResetAt: 123 }, { canOpenPayment: true })?.quotaResetAt).toBeUndefined()
  })

  test('POO-239: overdraft mirrors the insufficient-credit role split with its own copy', () => {
    // Owner/personal: the trusted recharge handoff stays primary.
    const owner = decideChatAccessBanner({ issue: 'overdraft', refreshable: true }, { canOpenPayment: true })
    expect(owner).toMatchObject({
      variant: 'destructive',
      messageKey: 'chat.statusBanner.overdraft',
      action: 'recharge',
      secondaryAction: 'recheck-billing',
    })
    // Member: contact-an-admin copy, never a recharge button.
    const member = decideChatAccessBanner({ issue: 'overdraft', refreshable: true }, { canOpenPayment: false })
    expect(member).toMatchObject({
      variant: 'destructive',
      messageKey: 'chat.statusBanner.overdraftMember',
      secondaryAction: 'recheck-billing',
    })
    expect(member?.action).toBeUndefined()
    // An unproven latch source keeps the recharge contract but drops the refresh.
    expect(decideChatAccessBanner({ issue: 'overdraft' }, { canOpenPayment: true })).toMatchObject({
      messageKey: 'chat.statusBanner.overdraft',
      action: 'recharge',
    })
    // Amount-free by contract: no reset promise on this class either.
    expect(decideChatAccessBanner({ issue: 'overdraft', quotaResetAt: 123 }, { canOpenPayment: true })?.quotaResetAt).toBeUndefined()
    // The banner copy keys resolve in the bundled resources (zh-Hans contract copy).
    expect(i18n.t('chat.statusBanner.overdraft')).not.toContain('chat.statusBanner.overdraft')
    expect(i18n.t('chat.statusBanner.overdraftMember')).not.toContain('chat.statusBanner.overdraftMember')
  })

  test('period quota WITH a server-provided reset fact shows the conditional reset copy', () => {
    const decision = decideChatAccessBanner({ issue: 'quota-exhausted', quotaResetAt: 1735689600000 }, { canOpenPayment: true })
    expect(decision).toMatchObject({
      variant: 'destructive',
      messageKey: 'chat.statusBanner.quotaExhaustedWithReset',
      quotaResetAt: 1735689600000,
    })
    expect(decision?.action).toBeUndefined()
    // U2: a recharge cannot lift a period quota — no recheck either.
    expect(decision?.secondaryAction).toBeUndefined()
  })

  test('plain 429 (no reset fact) stays promise-free', () => {
    const decision = decideChatAccessBanner({ issue: 'quota-exhausted' }, { canOpenPayment: true })
    expect(decision).toMatchObject({
      variant: 'destructive',
      messageKey: 'chat.statusBanner.quotaExhaustedNoReset',
    })
    expect(decision?.quotaResetAt).toBeUndefined()
  })

  test('non-billing issues keep their existing semantics (U2: no recheck on hard blocks)', () => {
    expect(decideChatAccessBanner({ issue: 'no-ai-service' }, { canOpenPayment: true }))
      .toMatchObject({ variant: 'info', messageKey: 'chat.statusBanner.noAiService' })
    expect(decideChatAccessBanner({ issue: 'account-disabled' }, { canOpenPayment: true }))
      .toMatchObject({ variant: 'destructive', messageKey: 'chat.statusBanner.accountDisabled' })
    expect(decideChatAccessBanner({ issue: 'ai-config-syncing' }, { canOpenPayment: false }))
      .toMatchObject({ variant: 'info', messageKey: 'chat.statusBanner.aiConfigSyncing' })
    expect(decideChatAccessBanner({ issue: 'ai-config-sync-failed' }, { canOpenPayment: false }))
      .toMatchObject({ variant: 'destructive', messageKey: 'chat.statusBanner.aiConfigSyncFailed', action: 'retry-ai-config-sync' })
    for (const issue of ['account-disabled', 'ai-config-syncing', 'ai-config-sync-failed'] as const) {
      expect(decideChatAccessBanner({ issue }, { canOpenPayment: true })?.secondaryAction).toBeUndefined()
    }
  })

  test('U10: no-ai-service in a PERSONAL space drops the misleading "admin" copy', () => {
    // POO-271 supersedes the copy-only U10 decision: a zero-credit personal
    // space has no AI connection to reach, so the banner guides to
    // recharge + refresh instead of dead copy.
    const decision = decideChatAccessBanner({ issue: 'no-ai-service' }, { canOpenPayment: true, isPersonalSpace: true })
    expect(decision).toMatchObject({
      variant: 'info',
      messageKey: 'noAiService.personalGuidance',
      // Primary: the SAME trusted recharge handoff as the insufficient-credit
      // banner (canOpenPayment is always true for a settled personal space).
      action: 'recharge',
      // Secondary: the scoped connection sync — a fresh recharge/redemption/
      // gift continues without a re-login.
      secondaryAction: 'retry-ai-config-sync',
    })
    // canOpenPayment false (mid-switch): guidance + refresh stay, only the
    // recharge button drops.
    const noPayment = decideChatAccessBanner({ issue: 'no-ai-service' }, { canOpenPayment: false, isPersonalSpace: true })
    expect(noPayment).toMatchObject({
      variant: 'info',
      messageKey: 'noAiService.personalGuidance',
      secondaryAction: 'retry-ai-config-sync',
    })
    expect(noPayment?.action).toBeUndefined()
    // The enterprise/shared variant is unchanged: copy-only, no actions.
    const enterprise = decideChatAccessBanner({ issue: 'no-ai-service' }, { canOpenPayment: true, isPersonalSpace: false })
    expect(enterprise).toMatchObject({ variant: 'info', messageKey: 'chat.statusBanner.noAiService' })
    expect(enterprise?.action).toBeUndefined()
    expect(enterprise?.secondaryAction).toBeUndefined()
    // Playground / no-provider scope defaults to the shared variant.
    expect(decideChatAccessBanner({ issue: 'no-ai-service' }, { canOpenPayment: true }))
      .toMatchObject({ variant: 'info', messageKey: 'chat.statusBanner.noAiService' })
    // The guidance copy and the refresh label ship in BOTH launch locales —
    // the decision keys must resolve, not echo (en + zh-Hans bundles).
    const enBundle = i18n.getResourceBundle('en', 'translation') as Record<string, string>
    const zhBundle = i18n.getResourceBundle('zh-Hans', 'translation') as Record<string, string>
    for (const key of ['noAiService.personalGuidance', 'chat.statusBanner.refresh', 'chat.statusBanner.recharge']) {
      expect(enBundle[key], `en.json is missing ${key}`).toBeTruthy()
      expect(zhBundle[key], `zh-Hans.json is missing ${key}`).toBeTruthy()
      expect(i18n.t(key)).not.toContain(key)
    }
    // The product owner's confirmed zh-Hans guidance copy is verbatim.
    expect(zhBundle['noAiService.personalGuidance'])
      .toBe('个人空间暂时无法使用 AI。请先在「积分与用量」充值或兑换积分；如果你刚刚充值或兑换，点「刷新」即可继续。')
  })

  test('no status renders no banner', () => {
    expect(decideChatAccessBanner(null, { canOpenPayment: true })).toBeNull()
    expect(decideChatAccessBanner(undefined, { canOpenPayment: false })).toBeNull()
  })
})

describe('chat billing error localization (journey #1)', () => {
  test('the POLO_INSUFFICIENT_CREDIT sentinel is a known billing error', () => {
    expect(isKnownChatBillingErrorText('POLO_INSUFFICIENT_CREDIT: Insufficient balance. Recharge to continue.')).toBe(true)
    expect(isKnownChatBillingErrorText('  POLO_INSUFFICIENT_CREDIT: leading space')).toBe(true)
  })

  test('known billing errors localize the bubble and move the raw text to details', () => {
    const raw = 'POLO_INSUFFICIENT_CREDIT: Insufficient balance. Recharge to continue.'
    const localized = localizeChatBillingError(raw)
    // The sentinel must not BE the visible bubble anymore (it rides the
    // collapsible details instead). The exact localized copy is i18n's job.
    const content = typeof localized.content === 'string' ? localized.content : String(localized.content)
    expect(content).not.toContain('POLO_INSUFFICIENT_CREDIT')
    expect(content).not.toBe(raw)
    expect(localized.errorOriginal).toBe(raw)
    expect(localized.errorTitle).toBeDefined()
  })

  test('unknown error text is returned untouched', () => {
    const raw = 'network timeout after 30000ms'
    expect(localizeChatBillingError(raw)).toEqual({ content: raw })
    // Billing-unavailable is a DIFFERENT channel state — never rebranded as
    // insufficient credit here.
    expect(isKnownChatBillingErrorText('POLO_BILLING_UNAVAILABLE')).toBe(false)
  })
})

describe('formatQuotaResetTime', () => {
  test('formats a real epoch without throwing and preserves the point in time', () => {
    const text = formatQuotaResetTime(1735689600000, 'en')
    expect(text.length).toBeGreaterThan(0)
    expect(text).not.toBe('1735689600000')
  })

  test('falls back to the raw value for junk input', () => {
    expect(formatQuotaResetTime(Number.NaN, 'en')).toBe('NaN')
  })
})
