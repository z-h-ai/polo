/**
 * CircleSubscriptionPanel interaction tests (POO-70 C6 / POO-95).
 *
 * Isolated-process host (own bun process via `bun test --isolate <file>`,
 * same pattern as MyCirclesPage.interaction.isolated.ts): the ProductSpace
 * binding is a mutable module double, the trusted C1 bridge and
 * `electronAPI.openUrl` are mutable window stubs, and the panel mounts under
 * the REAL C2 resource provider so the scope fence is exercised for real.
 * Interactions use the fireEvent/act conventions; controlled round-trips are
 * released inside `await act(async () => ...)`.
 *
 * Scenarios (P70-SUBSCRIPTION-01/02/03):
 * - 01 display: identity + status header; price/period/validity each ONCE;
 *   月/年 wording ONLY from the preview periodKind (calendar_month /
 *   calendar_year); free circles show no renewal surface; null price states
 *   web confirmation instead of a fabricated amount; a changed preview price
 *   is a re-confirmation fact and the handoff still opens.
 * - 02 handoff: renewal opens ONLY after the preview GET through the
 *   renderer gate; cap opens nothing (no order, no QR, no payment SDK);
 *   blocked/untrusted URLs never reach openUrl; launch failure retries
 *   WITHOUT a second GET.
 * - 03 recovery: expired renders the restore entry and never the cap; the
 *   cap state keeps 查看原订单 (getOrder receipt is display history, G5);
 *   preview/order failures are distinct retryable states; the exit region
 *   is a reserved mount point and onLeave/onReturn are NEVER invoked here.
 * - Cross-circle isolation (P70 旧回执不串圈): switching the circle drops
 *   ALL internal state synchronously and invalidates in-flight
 *   preview/order/openUrl round-trips — a late receipt or rejection from the
 *   previous circle never lands on the new circle's panel.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import type { ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type {
  MemberCircleRenewalPreview,
  MemberCircleSnapshot,
  MemberMembership,
  OriginalCircleOrder,
} from '@polo-ai/shared/admin'

// -------------------------------------------------------------------------
// Isolated-process host
// -------------------------------------------------------------------------

GlobalRegistrator.register()
setupI18n()
await i18n.changeLanguage('zh-Hans')

let productSpaceContextState: unknown = {
  accountId: 'account-a-fixture',
  activeProductSpaceId: 'personal-space',
  personalProductSpaceId: 'personal-space',
  productSpaceContextKey: '["product-space",1,"account-a-fixture","personal-space"]',
  contextVersion: 1,
  activeProductSpace: { id: 'personal-space', kind: 'personal', name: '个人空间', accessMode: 'active' },
}

mock.module('@/context/ProductSpaceContext', () => ({
  useOptionalProductSpaceContext: () => productSpaceContextState,
  useProductSpaceContext: () => productSpaceContextState,
}))

// The shared workbench styles use the Vite-only theme loader outside this
// interaction contract; keep the same light-mode host as the detail tests.
mock.module('@/context/ThemeContext', () => ({ useOptionalTheme: () => undefined }))

const { act, cleanup, fireEvent, render, screen, waitFor } = await import('@testing-library/react')
const { MemberCircleResourceProvider } = await import('@/context/MemberCircleResourceContext')
const {
  CircleSubscriptionPanel,
  formatSubscriptionDate,
  formatSubscriptionPrice,
  resolveSubscriptionStatus,
  subscriptionPeriodLabel,
} = await import('../CircleSubscriptionPanel')

// -------------------------------------------------------------------------
// Fixtures (authoritative DTO shapes; no prototype demo amounts in prod code)
// -------------------------------------------------------------------------

const CONTROLLED_ORIGIN = 'https://creator.polo.z-h-ai.com'

/**
 * Relative fixture instants: an IN-PERIOD paid subscription must sit ahead of
 * the real clock, so its period end (and the renewal preview window) is
 * generated from Date.now() instead of a hardcoded date that ages into the
 * past. UTC ISO strings keep formatSubscriptionDate's calendar display
 * deterministic. Explicit past dates stay hardcoded where the fixture MEANS a
 * past instant (natural expiry, historical order records).
 */
function isoDaysFromNow(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString()
}

function circleFixture(overrides: Partial<MemberCircleSnapshot> = {}): MemberCircleSnapshot {
  return {
    membershipId: 'membership-monthly-fixture',
    status: 'active',
    billingKind: 'paid',
    modeTransitionEndsAt: null,
    currentPeriodEnd: isoDaysFromNow(30),
    joinSource: 'share_link',
    joinedAt: '2026-09-01T00:00:00.000Z',
    circle: {
      circleId: 'circle-monthly-fixture',
      name: '晨星设计圈',
      purpose: '品牌语气分析等作品',
      status: 'active',
      ownerUserId: 'owner-uuid-fixture',
    },
    entitlements: [],
    ...overrides,
  }
}

function membershipFixture(overrides: Partial<MemberMembership> = {}): MemberMembership {
  return {
    membershipId: 'membership-monthly-fixture',
    status: 'active',
    billingKind: 'paid',
    modeTransitionEndsAt: null,
    currentPeriodEnd: isoDaysFromNow(30),
    suspendedReason: null,
    joinedAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
    paymentOrders: [
      {
        orderId: 'order-original-fixture',
        storedStatus: 'paid',
        amountMinor: 3900,
        currency: 'CNY',
        effectivePaymentStatus: 'paid',
        correction: null,
      },
    ],
    circle: {
      circleId: 'circle-monthly-fixture',
      name: '晨星设计圈',
      purpose: '品牌语气分析等作品',
      status: 'active',
      joinMode: 'paid',
      membershipPriceMinor: 3900,
      membershipCurrency: 'CNY',
      nextPeriodPriceMinor: null,
      nextPriceEffectiveAt: null,
    },
    ...overrides,
  }
}

/** A DISTINCT second circle for cross-circle isolation probes. */
function circleBFixture(): MemberCircleSnapshot {
  return {
    ...circleFixture(),
    membershipId: 'membership-b-fixture',
    circle: {
      circleId: 'circle-b-fixture',
      name: '星河年度圈',
      purpose: '年度订阅样例',
      status: 'active',
      ownerUserId: 'owner-uuid-b-fixture',
    },
  }
}

function membershipBFixture(): MemberMembership {
  return {
    ...membershipFixture(),
    membershipId: 'membership-b-fixture',
    paymentOrders: [],
    circle: {
      circleId: 'circle-b-fixture',
      name: '星河年度圈',
      purpose: '年度订阅样例',
      status: 'active',
      joinMode: 'paid',
      membershipPriceMinor: 49000,
      membershipCurrency: 'CNY',
      nextPeriodPriceMinor: null,
      nextPriceEffectiveAt: null,
    },
  }
}

function previewFixture(overrides: Partial<MemberCircleRenewalPreview> = {}): MemberCircleRenewalPreview {
  return {
    membershipId: 'membership-monthly-fixture',
    circleId: 'circle-monthly-fixture',
    billingCycle: 'month',
    periodKind: 'calendar_month',
    priceMinor: 3900,
    currency: 'CNY',
    // The renewal window starts at the CURRENT period's end (ahead of now).
    anchorAt: isoDaysFromNow(30),
    projectedPeriodStartAt: isoDaysFromNow(30),
    projectedPeriodEndAt: isoDaysFromNow(60),
    periodCapEndAt: isoDaysFromNow(395),
    canRenew: true,
    capReason: null,
    ...overrides,
  }
}

function successPreviewPayload(overrides: Partial<MemberCircleRenewalPreview> = {}) {
  return {
    success: true as const,
    purchaseUrl: '/c/morning-star?renew=1',
    resolvedPurchaseUrl: `${CONTROLLED_ORIGIN}/c/morning-star?renew=1`,
    purchaseUrlResolutionError: null,
    preview: previewFixture(overrides),
  }
}

function orderFixture(overrides: Partial<OriginalCircleOrder> = {}): OriginalCircleOrder {
  return {
    orderId: 'order-original-fixture',
    storedStatus: 'paid',
    amountMinor: 3900,
    currency: 'CNY',
    checkoutUrl: '/c/morning-star',
    periodEndAt: '2026-11-02T00:00:00.000Z',
    circle: { circleId: 'circle-monthly-fixture', name: '晨星设计圈' },
    paymentOwner: 'B01',
    ...overrides,
  }
}

// -------------------------------------------------------------------------
// Mutable bridge stub (the only trusted-read authority in this harness)
// -------------------------------------------------------------------------

let previewResponse: unknown = successPreviewPayload()
let previewCalls = 0
let openUrlCalls: string[] = []
let orderResponse: unknown = { success: true as const, order: orderFixture() }
let orderCalls: string[] = []
// Injectable round-trip implementations (held-promise races override these).
let previewRenewalImpl: () => Promise<unknown> = () => {
  previewCalls += 1
  return Promise.resolve(previewResponse)
}
let getOrderImpl: (orderId: string) => Promise<unknown> = orderId => {
  orderCalls.push(orderId)
  return Promise.resolve(orderResponse)
}
let openUrlImpl: (url: string) => Promise<void> = url => {
  openUrlCalls.push(url)
  return Promise.resolve()
}

function installBridge() {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      memberCircles: {
        list: () => Promise.resolve({ success: true, circles: [circleFixture()] }),
        listMemberships: () => Promise.resolve({ success: true, memberships: [membershipFixture()] }),
        previewRenewal: () => previewRenewalImpl(),
        getOrder: (orderId: string) => getOrderImpl(orderId),
        getCheckoutResult: () => Promise.resolve({ success: false as const, errorCode: 'not_found' as const, message: 'unused' }),
        getUpdates: () => Promise.resolve({ success: false as const, errorCode: 'not_found' as const, message: 'unused' }),
        getProfile: () => Promise.resolve({ success: false as const, errorCode: 'not_found' as const, message: 'unused' }),
        getSupport: () => Promise.resolve({ success: false as const, errorCode: 'not_found' as const, message: 'unused' }),
        leave: () => Promise.resolve({ success: false as const, errorCode: 'not_found' as const, message: 'unused' }),
      },
      openUrl: (url: string) => openUrlImpl(url),
    },
  })
}

beforeEach(() => {
  productSpaceContextState = {
    accountId: 'account-a-fixture',
    activeProductSpaceId: 'personal-space',
    personalProductSpaceId: 'personal-space',
    productSpaceContextKey: '["product-space",1,"account-a-fixture","personal-space"]',
    contextVersion: 1,
    activeProductSpace: { id: 'personal-space', kind: 'personal', name: '个人空间', accessMode: 'active' },
  }
  previewResponse = successPreviewPayload()
  previewCalls = 0
  openUrlCalls = []
  orderResponse = { success: true as const, order: orderFixture() }
  orderCalls = []
  previewRenewalImpl = () => {
    previewCalls += 1
    return Promise.resolve(previewResponse)
  }
  getOrderImpl = orderId => {
    orderCalls.push(orderId)
    return Promise.resolve(orderResponse)
  }
  openUrlImpl = url => {
    openUrlCalls.push(url)
    return Promise.resolve()
  }
  installBridge()
})

afterEach(() => {
  cleanup()
})

function panelTree(props: Partial<Parameters<typeof CircleSubscriptionPanel>[0]> = {}): ReactElement {
  return createElement(I18nextProvider, { i18n }, createElement(MemberCircleResourceProvider, null,
    createElement(CircleSubscriptionPanel, {
      circle: circleFixture(),
      membership: membershipFixture(),
      ...props,
    }),
  ))
}

function renderPanel(props: Partial<Parameters<typeof CircleSubscriptionPanel>[0]> = {}) {
  return render(panelTree(props))
}

const price = (minor: number) => formatSubscriptionPrice(minor, 'CNY', 'zh-Hans')

// -------------------------------------------------------------------------
// Pure display helpers
// -------------------------------------------------------------------------

describe('subscription display helpers', () => {
  it('uses the preview periodKind discriminated union for 月/年 wording', () => {
    expect(subscriptionPeriodLabel({ periodKind: 'calendar_month' }, k => i18n.t(k)))
      .toBe('月度订阅')
    expect(subscriptionPeriodLabel({ periodKind: 'calendar_year' }, k => i18n.t(k)))
      .toBe('年度订阅')
    expect(subscriptionPeriodLabel(null, k => i18n.t(k))).toBeNull()
  })

  it('falls back to the circle row when no membership projection exists', () => {
    expect(resolveSubscriptionStatus(null, { status: 'expired' })).toBe('expired')
    expect(resolveSubscriptionStatus(membershipFixture({ status: 'suspended' }), { status: 'active' }))
      .toBe('suspended')
  })

  it('renders provider instants as deterministic UTC calendar dates', () => {
    expect(formatSubscriptionDate('2026-11-02T00:00:00.000Z')).toBe('2026-11-02')
    expect(formatSubscriptionDate('not-a-date')).toBe('')
  })

  it('renders minor-unit prices and never fabricates unavailable amounts', () => {
    expect(formatSubscriptionPrice(3900, 'CNY', 'zh-Hans')).toContain('39')
    expect(formatSubscriptionPrice(0, 'CNY', 'zh-Hans')).toContain('0.00')
    const unknownCurrency = formatSubscriptionPrice(29900, 'XYZ', 'zh-Hans')
    expect(unknownCurrency.startsWith('XYZ')).toBe(true)
    expect(unknownCurrency).toContain('299.00')
    expect(formatSubscriptionPrice(null, 'CNY', 'zh-Hans')).toBe('')
    expect(formatSubscriptionPrice(3900, null, 'zh-Hans')).toBe('')
    expect(formatSubscriptionPrice(-1, 'CNY', 'zh-Hans')).toBe('')
  })
})

// -------------------------------------------------------------------------
// P70-SUBSCRIPTION-01 — display
// -------------------------------------------------------------------------

describe('P70-SUBSCRIPTION-01: identity, single occurrence, authoritative period', () => {
  it('shows circle identity and effective status in the header; monthly wording from preview', async () => {
    const membership = membershipFixture()
    renderPanel({ membership })
    // POO-453 B3 U7 (DEV-26，POO-453 复审校正措辞)：圈子名由页头展示一次；
    // 状态 pill 是整体移除（不是搬去页头）——分区根只留 data-status 属性，
    // 非 active 的视觉承载才在页头。
    expect(screen.queryByTestId('circle-subscription-circle-name')).toBeNull()
    const status = await screen.findByTestId('circle-subscription-panel')
    expect(status.getAttribute('data-status')).toBe('active')
    const period = await screen.findByTestId('circle-subscription-period-value')
    expect(period.textContent).toContain('月度订阅')
    expect(period.textContent).toContain(price(3900))
    expect(period.textContent).toContain('/ 月')
    // Validity is the membership currentPeriodEnd, rendered ONCE — the same
    // UTC calendar date formatSubscriptionDate derives from the fixture.
    const validity = screen.getByTestId('circle-subscription-validity-value')
    expect(validity.textContent).toContain(`有效至 ${formatSubscriptionDate(membership.currentPeriodEnd!)}`)
  })

  it('stays active while the current paid period runs and only the renewal order is pending', async () => {
    const membership = membershipFixture({
      paymentOrders: [
        {
          orderId: 'order-renewal-pending',
          storedStatus: 'pending',
          amountMinor: 3900,
          currency: 'CNY',
          effectivePaymentStatus: 'pending',
          correction: null,
        },
        {
          orderId: 'order-current-paid',
          storedStatus: 'paid',
          amountMinor: 3900,
          currency: 'CNY',
          effectivePaymentStatus: 'paid',
          correction: null,
        },
      ],
    })
    renderPanel({ membership })
    const status = await screen.findByTestId('circle-subscription-panel')
    expect(status.getAttribute('data-status')).toBe('active')
    expect(screen.getByTestId('circle-subscription-validity-value').textContent)
      .toContain(`有效至 ${formatSubscriptionDate(membership.currentPeriodEnd!)}`)
  })

  it('renders price and period exactly once (no duplication anywhere in the section)', async () => {
    const membership = membershipFixture()
    const { container } = renderPanel({ membership })
    await screen.findByTestId('circle-subscription-renew')
    const validUntil = `有效至 ${formatSubscriptionDate(membership.currentPeriodEnd!)}`
    const occurrences = container.textContent!.split(price(3900)).length - 1
    expect(occurrences).toBe(1)
    expect(container.textContent!.split('月度订阅').length - 1).toBe(1)
    expect(container.textContent!.split(validUntil).length - 1).toBe(1)
  })

  it('takes yearly wording from the preview period union, never from the list layer', async () => {
    previewResponse = successPreviewPayload({
      billingCycle: 'year',
      periodKind: 'calendar_year',
      priceMinor: 39000,
      projectedPeriodEndAt: '2027-11-02T00:00:00.000Z',
      periodCapEndAt: '2028-11-02T00:00:00.000Z',
    })
    renderPanel({ membership: membershipFixture({ circle: { ...membershipFixture().circle, membershipPriceMinor: 39000 } }) })
    const period = await screen.findByTestId('circle-subscription-period-value')
    expect(period.textContent).toContain('年度订阅')
    expect(period.textContent).toContain('/ 年')
  })

  it('states web-confirmation for a null preview price instead of fabricating an amount', async () => {
    previewResponse = successPreviewPayload({ priceMinor: null })
    const { container } = renderPanel()
    await screen.findByTestId('circle-subscription-renew')
    expect(screen.getByTestId('circle-subscription-period-value').textContent).toContain('价格以公开页确认价格为准')
    expect(container.textContent).not.toContain(price(3900))
  })

  it('distinguishes an active free authorization from an ended free authorization', async () => {
    const activeCircle = circleFixture({ billingKind: 'free' })
    const activeMembership = membershipFixture({ billingKind: 'free' })
    renderPanel({ circle: activeCircle, membership: activeMembership })
    expect(screen.getByTestId('circle-subscription-validity-value').textContent).toContain('长期有效')

    cleanup()
    renderPanel({
      circle: circleFixture({ billingKind: 'free', status: 'expired' }),
      membership: membershipFixture({ billingKind: 'free', status: 'expired' }),
    })
    const validity = await screen.findByTestId('circle-subscription-validity-value')
    expect(validity.textContent).toContain('授权已结束')
    expect(validity.textContent).toContain('重新加入后可恢复')
    expect(validity.textContent).not.toContain('长期有效')
  })

  it('free circles show no renewal surface and issue no preview GET', async () => {
    const freeMembership = membershipFixture({
      status: 'active',
      billingKind: 'free',
      currentPeriodEnd: null,
      paymentOrders: [],
      circle: { ...membershipFixture().circle, joinMode: 'free', membershipPriceMinor: null, membershipCurrency: null },
    })
    const freeCircle = circleFixture({ billingKind: 'free', currentPeriodEnd: null })
    renderPanel({ circle: freeCircle, membership: freeMembership })
    await screen.findByTestId('circle-subscription-validity-value')
    expect(screen.queryByTestId('circle-subscription-renew')).toBeNull()
    expect(screen.queryByTestId('circle-subscription-preview-loading')).toBeNull()
    expect(previewCalls).toBe(0)
    // 免费 appears ONCE in the period row; 长期有效 lives in the validity row.
    const period = screen.getByTestId('circle-subscription-period-value')
    expect(period.textContent).toContain('免费')
    expect(period.textContent).not.toContain('长期有效')
    expect(screen.getByTestId('circle-subscription-validity-value').textContent).toContain('长期有效')
  })

  it('shows the authoritative next-period price fact once when provided', async () => {
    // The next price takes effect at a FUTURE instant relative to the clock.
    const nextPriceEffectiveAt = isoDaysFromNow(20)
    renderPanel({
      membership: membershipFixture({
        circle: {
          ...membershipFixture().circle,
          nextPeriodPriceMinor: 4900,
          nextPriceEffectiveAt,
        },
      }),
    })
    const note = await screen.findByTestId('circle-subscription-next-price')
    expect(note.textContent).toContain(formatSubscriptionDate(nextPriceEffectiveAt))
    expect(note.textContent).toContain(price(4900))
  })

  it('a changed preview price is a re-confirmation fact and the handoff still opens (价格变化可恢复)', async () => {
    // Circle DTO says 3900; the authoritative preview comes back at 4900.
    previewResponse = successPreviewPayload({ priceMinor: 4900 })
    const { container } = renderPanel()
    const changed = await screen.findByTestId('circle-subscription-preview-price-changed')
    expect(changed.textContent).toContain(price(4900))
    expect(changed.textContent).toContain('以网页确认价格为准')
    // The changed price is stated once for the change fact itself; the
    // period row carries the CURRENT preview price.
    expect(container.textContent!.split(price(4900)).length - 1).toBe(2)
    // The re-confirmation happens on the web page: the handoff still opens.
    fireEvent.click(screen.getByTestId('circle-subscription-renew'))
    await waitFor(() => expect(openUrlCalls).toHaveLength(1))
    expect(openUrlCalls[0]).toBe(`${CONTROLLED_ORIGIN}/c/morning-star?renew=1`)
  })
})

// -------------------------------------------------------------------------
// P70-SUBSCRIPTION-02 — preview GET then browser handoff
// -------------------------------------------------------------------------

describe('P70-SUBSCRIPTION-02: preview-then-open, fail closed, no payment surface', () => {
  it('renewal opens the resolved creator path after the single preview GET', async () => {
    renderPanel()
    await screen.findByTestId('circle-subscription-renew')
    // The auto preview GET happened exactly once; renew must NOT re-GET.
    expect(previewCalls).toBe(1)
    fireEvent.click(screen.getByTestId('circle-subscription-renew'))
    await waitFor(() => expect(openUrlCalls).toHaveLength(1))
    expect(openUrlCalls[0]).toBe(`${CONTROLLED_ORIGIN}/c/morning-star?renew=1`)
    expect(previewCalls).toBe(1)
    // No order creation surface exists on this panel.
    expect(screen.queryByTestId('circle-subscription-cap')).toBeNull()
  })

  it('renews after re-fetching the preview when the held one failed', async () => {
    previewResponse = { success: false as const, errorCode: 'network_error' as const, message: 'down' }
    renderPanel()
    const error = await screen.findByTestId('circle-subscription-preview-error')
    expect(error.textContent).toContain('续费预览获取失败')
    expect(screen.queryByTestId('circle-subscription-renew')).toBeNull()
    // Recovery: retry the preview GET, then the CTA appears and opens.
    previewResponse = successPreviewPayload()
    fireEvent.click(screen.getByTestId('circle-subscription-preview-retry'))
    await screen.findByTestId('circle-subscription-renew')
    expect(previewCalls).toBe(2)
    fireEvent.click(screen.getByTestId('circle-subscription-renew'))
    await waitFor(() => expect(openUrlCalls).toHaveLength(1))
  })

  it('never opens a blocked/untrusted handoff and shows the fail-closed reason', async () => {
    previewResponse = {
      ...successPreviewPayload(),
      purchaseUrl: 'https://evil.example.com/c/morning-star?renew=1',
      resolvedPurchaseUrl: null,
      purchaseUrlResolutionError: 'untrusted_purchase_url_origin' as const,
    }
    renderPanel()
    await screen.findByTestId('circle-subscription-handoff-blocked')
    expect(screen.getByTestId('circle-subscription-handoff-blocked').textContent)
      .toContain('来源不受信任')
    expect(openUrlCalls).toHaveLength(0)
    // The CTA stays hidden while the handoff is blocked: nothing may open.
    expect(screen.queryByTestId('circle-subscription-renew')).toBeNull()
  })

  it('a browser launch failure is a distinct retryable state that re-opens without a second GET', async () => {
    openUrlImpl = () => Promise.reject(new Error('launch failed'))
    renderPanel()
    await screen.findByTestId('circle-subscription-renew')
    fireEvent.click(screen.getByTestId('circle-subscription-renew'))
    const failed = await screen.findByTestId('circle-subscription-open-failed')
    expect(failed.textContent).toContain('续费网页启动失败')
    const getsAfterFailure = previewCalls
    // Recovery retries the LAUNCH, not the preview GET.
    openUrlImpl = url => {
      openUrlCalls.push(url)
      return Promise.resolve()
    }
    fireEvent.click(screen.getByTestId('circle-subscription-open-retry'))
    await waitFor(() => expect(screen.queryByTestId('circle-subscription-open-failed')).toBeNull())
    expect(openUrlCalls).toHaveLength(1)
    expect(previewCalls).toBe(getsAfterFailure)
  })

  it('the cap state creates no order and opens nothing, keeping 查看原订单 available', async () => {
    previewResponse = successPreviewPayload({ canRenew: false, capReason: 'next_period_already_purchased' })
    renderPanel()
    await screen.findByTestId('circle-subscription-cap')
    expect(screen.queryByTestId('circle-subscription-renew')).toBeNull()
    expect(openUrlCalls).toHaveLength(0)
    expect(screen.getByTestId('circle-subscription-cap').textContent)
      .toContain('本次没有创建新订单或支付码')
    expect(screen.getByTestId('circle-subscription-cap-reason').textContent)
      .not.toContain('next_period_already_purchased')
    // 限额不建单仍可查原单.
    fireEvent.click(screen.getByTestId('circle-subscription-view-order'))
    await screen.findByTestId('circle-subscription-order')
    expect(orderCalls).toEqual(['order-original-fixture'])
    expect(screen.getByTestId('circle-subscription-order-id').textContent).toContain('order-original-fixture')
    expect(screen.getByTestId('circle-subscription-order-status').textContent).toContain('paid')
  })
})

// -------------------------------------------------------------------------
// P70-SUBSCRIPTION-03 — recovery, exit region reservation
// -------------------------------------------------------------------------

describe('P70-SUBSCRIPTION-03: expired recovery, order display, exit region', () => {
  it('an expired membership renders the restore entry and never the cap block', async () => {
    renderPanel({
      circle: circleFixture({ status: 'expired' }),
      membership: membershipFixture({ status: 'expired', currentPeriodEnd: '2026-09-01T00:00:00.000Z' }),
    })
    const status = await screen.findByTestId('circle-subscription-panel')
    expect(status.getAttribute('data-status')).toBe('expired')
    const restore = await screen.findByTestId('circle-subscription-renew-restore')
    expect(restore.textContent).toContain('续费恢复')
    expect(screen.queryByTestId('circle-subscription-cap')).toBeNull()
    const validity = screen.getByTestId('circle-subscription-validity-value')
    expect(validity.textContent).toContain('2026-09-01 到期')
  })

  it('POO-70 visual review R1 F3: a leave-ended membership (period still running) shows the restore badge and the revoked validity fact, and NO projected renewal', async () => {
    // F1 leave receipt shape: expired while the paid period is still ahead —
    // the leave/early-termination display state (period end generated ahead
    // of the clock; the revocation fact must replace the date, not sit beside
    // it).
    const periodEnd = isoDaysFromNow(21)
    renderPanel({
      circle: circleFixture({ status: 'expired' }),
      membership: membershipFixture({ status: 'expired', currentPeriodEnd: periodEnd }),
    })
    const status = await screen.findByTestId('circle-subscription-panel')
    expect(status.getAttribute('data-status')).toBe('expired')
    // The restore vocabulary lives on the page heading + validity revoked
    // face below — the panel no longer renders a status pill (DEV-26).
    // The validity row carries the revocation fact, not the contradictory
    // future date; the 续费恢复 recovery entry stays.
    // (POO-453 复审补位：原「待恢复」分区脸断言删除后的替代——恢复词汇必须
    // 出现在分区根的可见文本上，而不是只活在页头。)
    expect(status.textContent).toContain('续费恢复')
    const validity = await screen.findByTestId('circle-subscription-validity-revoked')
    expect(validity.textContent).toContain('授权已撤销')
    expect(screen.getByTestId('circle-subscription-validity-value').textContent)
      .not.toContain(formatSubscriptionDate(periodEnd))
    const restore = await screen.findByTestId('circle-subscription-renew-restore')
    expect(restore.textContent).toContain('续费恢复')
    // The projected 续期 block contradicts the revoked authorization — hidden.
    expect(screen.queryByTestId('circle-subscription-projected-term')).toBeNull()
  })

  it('an expired membership never shows the purchase-cap state, even when capped (fail closed)', async () => {
    previewResponse = successPreviewPayload({ canRenew: false, capReason: 'any_cap' })
    renderPanel({
      circle: circleFixture({ status: 'expired' }),
      membership: membershipFixture({ status: 'expired', currentPeriodEnd: '2026-09-01T00:00:00.000Z' }),
    })
    await screen.findByTestId('circle-subscription-panel')
    expect(screen.queryByTestId('circle-subscription-cap')).toBeNull()
    // No dead button either: the server said cannot renew, so nothing opens.
    expect(screen.queryByTestId('circle-subscription-renew-restore')).toBeNull()
    expect(openUrlCalls).toHaveLength(0)
  })

  it('a suspended membership fails closed: reason shown, no renewal CTA, no cap block', async () => {
    previewResponse = successPreviewPayload({ canRenew: false, capReason: 'any_cap' })
    renderPanel({
      membership: membershipFixture({
        status: 'suspended',
        suspendedReason: 'payment_review',
      }),
    })
    const reason = await screen.findByTestId('circle-subscription-suspended-reason')
    expect(reason.textContent).toBe('payment_review')
    expect(screen.queryByTestId('circle-subscription-renew')).toBeNull()
    expect(screen.queryByTestId('circle-subscription-renew-restore')).toBeNull()
    // The cap copy is only meaningful for an ACTIVE membership's early
    // renewal — a suspended member gets the reason, never the limit block.
    expect(screen.queryByTestId('circle-subscription-cap')).toBeNull()
    expect(openUrlCalls).toHaveLength(0)
  })

  it('an order read failure is distinct and retryable; the receipt stays display-only (G5)', async () => {
    orderResponse = { success: false as const, errorCode: 'network_error' as const, message: 'down' }
    renderPanel()
    await screen.findByTestId('circle-subscription-renew')
    fireEvent.click(screen.getByTestId('circle-subscription-view-order-cta'))
    const failed = await screen.findByTestId('circle-subscription-order-failed')
    expect(failed.textContent).toContain('原订单查询失败')
    orderResponse = { success: true as const, order: orderFixture() }
    fireEvent.click(screen.getByTestId('circle-subscription-order-retry'))
    await screen.findByTestId('circle-subscription-order')
    expect(screen.getByTestId('circle-subscription-order').textContent)
      .toContain('订单记录仅作展示')
    expect(screen.getByTestId('circle-subscription-order-period-end').textContent).toContain('2026-11-02')
  })

  it('reserves the exit region and never invokes onLeave/onReturn by itself', async () => {
    const onLeave = mock(() => {})
    const onReturn = mock(() => {})
    renderPanel({ onLeave, onReturn })
    await screen.findByTestId('circle-subscription-renew')
    // Exercise every interactive control above before judging the contract.
    fireEvent.click(screen.getByTestId('circle-subscription-view-order-cta'))
    await screen.findByTestId('circle-subscription-order')
    fireEvent.click(screen.getByTestId('circle-subscription-renew'))
    await waitFor(() => expect(openUrlCalls).toHaveLength(1))
    expect(screen.getByTestId('circle-subscription-exit-region')).toBeTruthy()
    expect(onLeave).not.toHaveBeenCalled()
    expect(onReturn).not.toHaveBeenCalled()
  })
})

// -------------------------------------------------------------------------
// Cross-circle isolation (P70 旧回执不串圈 — P2 regression guards)
// -------------------------------------------------------------------------

describe('cross-circle isolation: switching circles drops state and invalidates in-flight round-trips', () => {
  function switchToB(view: ReturnType<typeof renderPanel>) {
    // Same provider tree position, NEW circle props → the panel's identity
    // switch hygiene must fire (state drop + seq invalidation).
    view.rerender(panelTree({ circle: circleBFixture(), membership: membershipBFixture() }))
  }

  it('settled state never bleeds across a circle switch', async () => {
    const view = renderPanel()
    await screen.findByTestId('circle-subscription-renew')
    fireEvent.click(screen.getByTestId('circle-subscription-view-order-cta'))
    await screen.findByTestId('circle-subscription-order')
    expect(screen.getByTestId('circle-subscription-order-id').textContent).toContain('order-original-fixture')
    // Switch to the year circle B; B's own preview arrives afterwards.
    previewResponse = successPreviewPayload({
      membershipId: 'membership-b-fixture',
      circleId: 'circle-b-fixture',
      billingCycle: 'year',
      periodKind: 'calendar_year',
      priceMinor: 49000,
    })
    switchToB(view)
    await screen.findByTestId('circle-subscription-renew')
    // The previous circle's order receipt is gone; B's OWN identity shows —
    // B's preview payload renders its 年度订阅 cycle. (POO-453 复审：DEV-26 把
    // 圈子名移去页头后分区根不再有 name testid，B 圈正向判别改骑 period 事实
    // ——「存在」判别，不只是 A 圈数据已消失。)
    expect(screen.queryByTestId('circle-subscription-order')).toBeNull()
    expect(screen.queryByTestId('circle-subscription-order-id')).toBeNull()
    expect(screen.getByTestId('circle-subscription-period-value').textContent).toContain('年度订阅')
  })

  it('a late getOrder receipt resolved AFTER the switch never renders (in-flight guard)', async () => {
    let releaseOrder: (value: unknown) => void = () => {}
    getOrderImpl = orderId => {
      orderCalls.push(orderId)
      return new Promise(resolve => {
        releaseOrder = resolve
      })
    }
    const view = renderPanel()
    await screen.findByTestId('circle-subscription-renew')
    fireEvent.click(screen.getByTestId('circle-subscription-view-order-cta'))
    // The round-trip is still in flight when the user switches circles.
    previewResponse = successPreviewPayload({
      membershipId: 'membership-b-fixture',
      circleId: 'circle-b-fixture',
      billingCycle: 'year',
      periodKind: 'calendar_year',
      priceMinor: 49000,
    })
    switchToB(view)
    await screen.findByTestId('circle-subscription-renew')
    // The stale receipt lands NOW: it belongs to the previous identity and
    // must be dropped instead of rendering under circle B.
    await act(async () => {
      releaseOrder({ success: true as const, order: orderFixture() })
    })
    expect(screen.queryByTestId('circle-subscription-order')).toBeNull()
    expect(screen.queryByTestId('circle-subscription-order-id')).toBeNull()
    // POO-453 复审：B 圈正向判别——stale 回执被丢的同时，B 自己的预览事实
    // （年度订阅周期）确实渲染在分区下，不是只剩一片空白。
    expect(screen.getByTestId('circle-subscription-period-value').textContent).toContain('年度订阅')
  })

  it('a late openUrl rejection resolved AFTER the switch never renders a dead banner (in-flight guard)', async () => {
    let rejectLaunch: (reason?: unknown) => void = () => {}
    openUrlImpl = url => {
      openUrlCalls.push(url)
      return new Promise((_resolve, reject) => {
        rejectLaunch = reject
      })
    }
    const view = renderPanel()
    await screen.findByTestId('circle-subscription-renew')
    fireEvent.click(screen.getByTestId('circle-subscription-renew'))
    expect(openUrlCalls).toHaveLength(1)
    // Switch while the launch round-trip is still pending.
    previewResponse = successPreviewPayload({
      membershipId: 'membership-b-fixture',
      circleId: 'circle-b-fixture',
      billingCycle: 'year',
      periodKind: 'calendar_year',
      priceMinor: 49000,
    })
    switchToB(view)
    await screen.findByTestId('circle-subscription-renew')
    await act(async () => {
      rejectLaunch(new Error('launch failed'))
    })
    // No launch-failure banner from the PREVIOUS circle's attempt on B.
    expect(screen.queryByTestId('circle-subscription-open-failed')).toBeNull()
    // B's own renewal CTA is live, not stuck in the previous opening state.
    const renewB = screen.getByTestId('circle-subscription-renew')
    expect((renewB as HTMLButtonElement).disabled).toBe(false)
    // POO-453 复审：B 圈正向判别——B 自己的预览事实（年度订阅周期）已渲染。
    expect(screen.getByTestId('circle-subscription-period-value').textContent).toContain('年度订阅')
  })
})


describe('R4FIX current entitlement in subscription status', () => {
  it('expires on the real clock without another receipt, despite stored active and older paid history', async () => {
    const periodEnd = new Date(Date.now() + 180).toISOString()
    const current = membershipFixture({
      currentPeriodEnd: periodEnd,
      paymentOrders: [membershipFixture().paymentOrders[0]!, {
        ...membershipFixture().paymentOrders[0]!, orderId: 'older-paid',
      }],
    })
    renderPanel({ membership: current, circle: circleFixture({ currentPeriodEnd: periodEnd }) })
    expect(screen.getByTestId('circle-subscription-panel').getAttribute('data-status')).toBe('active')
    await waitFor(() => {
      expect(Date.now()).toBeGreaterThanOrEqual(Date.parse(periodEnd))
      expect(screen.getByTestId('circle-subscription-panel').getAttribute('data-status')).not.toBe('active')
    })
    // (DEV-26) 状态 pill 已移除，非 active 的视觉承载在页头；这里只看 data-status。
    expect(screen.getByTestId('circle-subscription-validity-value').textContent).not.toContain('有效至')
    expect(current.status).toBe('active')
  })

  for (const effectivePaymentStatus of ['refunded', 'disputed', 'pending', 'cancelled', 'failed']) {
    it(`uses correction-aware current entitlement for ${effectivePaymentStatus} ahead of an older paid order`, async () => {
      renderPanel({ membership: membershipFixture({
        paymentOrders: [{ ...membershipFixture().paymentOrders[0]!, orderId: 'latest-r4', effectivePaymentStatus },
          membershipFixture().paymentOrders[0]!],
      }) })
      const status = screen.getByTestId('circle-subscription-panel')
      if (effectivePaymentStatus === 'refunded' || effectivePaymentStatus === 'disputed') {
        // POO-453 复审：原「分区根 className 不含 bg-success」在 DEV-26 摘除
        // 状态 pill 后成了空断言（面板内该类 0 处）——改为有效判别：修正态
        // （accessState 判 restore）在分区根落在 expired 恢复脸，与 else 分支
        // 的 active 形成真实的两侧区分。
        expect(status.getAttribute('data-status')).toBe('expired')
      } else expect(status.getAttribute('data-status')).toBe('active')
    })
  }

  it('does not claim active on an expired paid circle fallback without a membership receipt', () => {
    renderPanel({ membership: null, circle: circleFixture({ currentPeriodEnd: '2000-01-01T00:00:00.000Z' }) })
    expect(screen.getByTestId('circle-subscription-panel').getAttribute('data-status')).not.toBe('active')
  })
})

// Current-period authority replaces recent-order inference; old tests stay unchanged.
describe('R4FIX-02 subscription consumes current-period authority', () => {
  for (const state of ['entitled', 'not_entitled', 'unknown'] as const) {
    it(`uses ${state} even when recent order history points the other way`, async () => {
      const { currentEntitlementFixture } = await import('../../../../../../../packages/shared/src/admin/__tests__/fixtures/current-entitlement')
      const base = membershipFixture()
      const member = {
        ...base,
        currentEntitlement: currentEntitlementFixture({ membershipId: base.membershipId, state, currentPeriodEnd: base.currentPeriodEnd, validUntil: base.currentPeriodEnd }),
        paymentOrders: Array.from({ length: 5 }, (_, i) => ({ ...base.paymentOrders[0]!, orderId: `future-${i}`, effectivePaymentStatus: state === 'entitled' ? 'cancelled' : 'paid' })),
      }
      renderPanel({ membership: member })
      expect(screen.getByTestId('circle-subscription-panel').getAttribute('data-status') === 'active').toBe(state === 'entitled')
    })
  }
  it('expires a free entitlement at validUntil without another receipt', async () => {
    const { currentEntitlementFixture } = await import('../../../../../../../packages/shared/src/admin/__tests__/fixtures/current-entitlement')
    const until = new Date(Date.now() + 180).toISOString()
    const member = membershipFixture({ billingKind: 'free', currentPeriodEnd: null })
    renderPanel({ circle: circleFixture({ billingKind: 'free', currentPeriodEnd: null }), membership: {
      ...member, currentEntitlement: currentEntitlementFixture({ membershipId: member.membershipId, currentPeriodEnd: null, validUntil: until, source: { ...currentEntitlementFixture().source, billingKind: 'free', orderId: null } }),
    } })
    expect(screen.getByTestId('circle-subscription-panel').getAttribute('data-status')).toBe('active')
    await waitFor(() => expect(screen.getByTestId('circle-subscription-panel').getAttribute('data-status')).not.toBe('active'))
  })
})


describe('R7 renewal cap reasons use maintained locale copy', () => {
  for (const [reason, key] of [['year_prepaid_next_period_only', 'poo70.c6.cap.ruleYear'], ['month_prepaid_cap_12_calendar_months', 'poo70.c6.cap.ruleMonth']] as const) {
    it(`renders ${reason} as user copy in all seven locales`, async () => {
      const { SUPPORTED_LANGUAGE_CODES } = await import('@polo-ai/shared/i18n')
      previewResponse = successPreviewPayload({ canRenew: false, capReason: reason })
      renderPanel()
      await screen.findByTestId('circle-subscription-cap-reason')
      for (const language of SUPPORTED_LANGUAGE_CODES) {
        await act(async () => { await i18n.changeLanguage(language) })
        expect(screen.getByTestId('circle-subscription-cap-reason').textContent).toBe(i18n.t(key))
        expect(screen.getByTestId('circle-subscription-cap').textContent).not.toContain(reason)
      }
    })
  }
})

it('R7 absent paid period remains unverified rather than active on a circle fallback', () => {
  expect(resolveSubscriptionStatus(null, { status: 'active', billingKind: 'paid', currentPeriodEnd: null })).not.toBe('active')
})
