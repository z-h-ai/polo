/**
 * POO-512 U2 / POO-578 U7 — one market card of the connector packages
 * (「连接器」tab), r3 redesign.
 *
 * Layout (workbench r3): top-aligned content (brand tile · name + one-liner)
 * with the action slot self-centered on the right; equal card heights come
 * from the grid's auto-rows-fr, never from card content. The three states:
 * idle = the plain「+」outline action; connecting = Spinner +「连接中」
 * (+ reopen-auth for the two window flows, + cancel X; the DingTalk
 * admin-pending wait keeps its own copy line), connected = a NON-INTERACTIVE
 * green「✓ 已连接」pill with the disconnect button stacked underneath (same
 * grid cell): hover on the card (group-hover) or keyboard focus
 * (focus-visible) fades the pill out and fades the destructive button in over
 * ~450ms. The button only fires onDisconnectRequest — the HOST owns the
 * confirm dialog; the card never disconnects directly.
 *
 * POO-578 U7 (定案): a connected-but-unclaimed MESSAGING package never shows
 * a number on the card. Instead of the old claim-code block, the action slot
 * becomes the constant amber「还差一步，发送配对码」button; hovering the card
 * reveals「断开连接」to its LEFT — absolutely positioned so the hidden state
 * occupies NOTHING (the one-liner keeps its full width; 定稿图
 * final-wecom-unpaired-hover-zoom). Clicking the amber button only ASKS —
 * onRequestPairing lets the HOST open the pairing dialog. Once the owner is
 * known the card is back to the plain connected structure. No digits
 * anywhere, in any state.
 *
 * Messaging cards add one read-only declaration from the package:
 * - firstMessageHint (企微/微信): until the owner's first inbound message
 *   (instance.messaging.firstInboundAt) the one-liner temporarily shows the
 *   hint sentence instead of the tagline.
 */

import { Check, ClipboardCopy, ExternalLink, Plus, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Spinner } from '@polo-ai/ui'
import type { ConnectionInstance } from '@polo-ai/shared/connectors'
import type { ConnectorPackage } from '@polo-ai/shared/connectors'
import { ConnectorBrandIcon } from '@/components/connectors/ConnectorBrandIcon'
import type { ConnectorBrand } from '@/components/connectors/ConnectorBrandIcon'

/** Every package is a cloud service with an official brand tile. */
const BRAND_TILES: Partial<Record<ConnectorPackage['id'], ConnectorBrand>> = {
  feishu: 'feishu',
  dingtalk: 'dingtalk',
  wecom: 'wecom',
  wechat: 'wechat',
}

/** r3 card shell: top-aligned content, action slot self-centered. */
const CARD_SHELL = 'flex items-start gap-[14px] rounded-2xl border border-border bg-surface p-[16px] client-material-card transition-colors duration-150 hover:border-foreground-20'

interface ConnectCardProps {
  pkg: ConnectorPackage
  /** Non-idle instance of this bundle; null/undefined = idle. */
  instance: ConnectionInstance | null | undefined
  onConnect: () => void
  /**
   * P1-5: the connecting card's cancel X calls this DIRECTLY (main cancels
   * the live session) — cancelling a wait never needs a confirm.
   */
  onDisconnect: () => void
  /**
   * POO-512 U2: clicking the connected card's revealed disconnect button only
   * ASKS the host — the market view owns the confirm dialog and the real
   * disconnect call.
   */
  onDisconnectRequest: () => void
  /**
   * POO-578 U7: the unclaimed messaging card's amber button only ASKS — the
   * host (market view / first-run window) owns the pairing dialog and its
   * claim-code fetch. Required: every host owns the dialog state machine.
   */
  onRequestPairing: () => void
  /**
   * POO-516 V12 (SETUP-02): 'market' (default) = the market tab card,
   * byte-identical to the pre-V12 render; 'setup' = the first-run window's
   * card — 未连「连接」文字胶囊 / 连接中「正在连接」+取消 / 已连恒绿胶囊，
   * the amber pair-pending button and the first-message hint are hidden.
   */
  variant?: 'market' | 'setup'
}

export function ConnectCard({ pkg, instance, onConnect, onDisconnect, onDisconnectRequest, onRequestPairing, variant = 'market' }: ConnectCardProps) {
  const { t } = useTranslation()
  const isSetup = variant === 'setup'
  const status = instance?.status === 'connecting' || instance?.status === 'connected' ? instance.status : 'idle'
  const brand = BRAND_TILES[pkg.id]
  // POO-664 U5 (FEED-06): a connected row whose messaging channel is in a
  // transient interruption shows the amber「连接中断，正在重连」pill instead
  // of pretending online. Same reminder tokens as the pair-pending amber
  // (bg-info/10 text-info-text) — 产品规定：新增态沿用现有提醒色令牌.
  const reconnecting = status === 'connected' && instance?.messaging?.state === 'reconnecting'
  // POO-486 U3 审批卡住态: the DingTalk device-code flow is parked on the
  // admin's one-click CLI-access approval (the same copy + forward button as
  // production; it never stretches the card — the wait line rides the right
  // action slot).
  const adminPending = pkg.id === 'dingtalk'
    && status === 'connecting'
    && instance?.error === 'admin_pending'

  // POO-512 U2 (企微/微信首条提示): package-declared hint + no accepted
  // first inbound message yet → the one-liner temporarily becomes the hint.
  const messaging = pkg.components.messaging
  const showFirstMessageHint = !isSetup && status === 'connected'
    && messaging?.firstMessageHint === true
    && !instance?.messaging?.firstInboundAt

  // POO-578 U7 (定案): connected + messaging package + owner not yet known →
  // the constant amber「还差一步，发送配对码」button (no digits on the card).
  const showPairPending = !isSetup && status === 'connected' && messaging !== undefined && instance?.owner === undefined

  const handleCopyAdminPending = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(t('connector.dingtalk.adminPendingCopyText'))
      toast.success(t('connector.dingtalk.adminPendingCopied'))
    } catch {
      // Clipboard unavailable (permissions) — the state line stays visible.
    }
  }

  return (
    <div
      data-testid={`connector-card-${pkg.id}`}
      data-connector-id={pkg.id}
      data-status={status}
      data-messaging-state={instance?.messaging?.state ?? 'unknown'}
      tabIndex={-1}
      className={status === 'connected' ? `group ${CARD_SHELL}` : CARD_SHELL}
    >
      {brand && <ConnectorBrandIcon platform={brand} />}

      <div className="min-w-0 flex-1">
        <h3 className="m-0 text-[15px] font-semibold leading-[1.4] text-foreground">{t(pkg.nameKey)}</h3>
        <p className="m-0 mt-[2px] truncate text-[13px] leading-[1.5] text-muted-foreground">
          {showFirstMessageHint ? t('connector.card.firstMessageHint') : t(pkg.taglineKey)}
        </p>
      </div>

      {status === 'idle' && isSetup && (
        <button
          type="button"
          data-testid={`connector-setup-connect-${pkg.id}`}
          className="flex flex-none items-center self-center rounded-full border border-border bg-transparent px-[12px] py-[4px] text-[12px] font-medium leading-[1.4] text-foreground outline-none transition-colors duration-150 hover:border-accent hover:text-accent focus-visible:outline-[3px] focus-visible:outline-[color-mix(in_srgb,var(--accent)_24%,transparent)] focus-visible:outline-offset-[2px]"
          onClick={onConnect}
        >
          {t('home.setup.state.connect')}
        </button>
      )}
      {status === 'idle' && !isSetup && (
        <button
          type="button"
          className="grid size-[30px] flex-none place-items-center self-center rounded-md border border-border bg-transparent text-muted-foreground outline-none transition-colors duration-150 hover:border-accent hover:text-accent focus-visible:outline-[3px] focus-visible:outline-[color-mix(in_srgb,var(--accent)_24%,transparent)] focus-visible:outline-offset-[2px]"
          aria-label={t('common.connect')}
          onClick={onConnect}
        >
          <Plus className="size-[16px]" strokeWidth={1.5} />
        </button>
      )}
      {status === 'connecting' && !adminPending && (
        <span className="flex flex-none items-center gap-[6px] self-center text-[12px] text-muted-foreground">
          <Spinner className="text-[14px]" />
          {isSetup ? t('home.setup.state.connecting') : t('common.connecting')}
          {/* POO-486 真机打磨（Today 的重开机制），POO-577 U4 收紧: the auth
              window may be closed by accident mid-flow — closing it HIDES the
              window while the connect flow settles its verdict (≤20s: 已授权
              → the flow continues; nothing → the connect cancels). For the
              auth-window connectors a second connect click on a live session
              only BRINGS THE WINDOW BACK TO FRONT (focus/moveTop — never a
              reload, which would drop a half-shown QR/device code); a fresh
              window opens from the known page URL when the window is gone,
              and a click while the page is still preparing is ignored (no
              error, no new session). wecom/wechat use in-app modals instead,
              so the affordance is only for the window-based flows.
              POO-516 V12: the setup card hides the reopen affordance. */}
          {!isSetup && (brand === 'feishu' || brand === 'dingtalk') && (
            <button
              type="button"
              className="grid size-[24px] place-items-center rounded-md border border-border bg-transparent text-muted-foreground outline-none transition-colors duration-150 hover:border-accent hover:text-accent focus-visible:outline-[3px] focus-visible:outline-[color-mix(in_srgb,var(--accent)_24%,transparent)] focus-visible:outline-offset-[2px]"
              aria-label={t('connector.card.reopenAuth')}
              title={t('connector.card.reopenAuth')}
              onClick={onConnect}
            >
              <ExternalLink className="size-[12px]" strokeWidth={1.5} />
            </button>
          )}
          {/* P1-5: a connecting card is always cancellable — the X rides the
              existing DISCONNECT (main cancels the live session), so a
              stalled device-code flow can never trap the user. */}
          <button
            type="button"
            className="grid size-[24px] place-items-center rounded-md border border-border bg-transparent text-muted-foreground outline-none transition-colors duration-150 hover:border-accent hover:text-accent focus-visible:outline-[3px] focus-visible:outline-[color-mix(in_srgb,var(--accent)_24%,transparent)] focus-visible:outline-offset-[2px]"
            aria-label={t('connector.card.cancel')}
            title={t('connector.card.cancel')}
            onClick={onDisconnect}
          >
            <X className="size-[14px]" strokeWidth={1.5} />
          </button>
        </span>
      )}
      {adminPending && (
        <span className="flex flex-none items-center gap-[6px] self-center text-[12px] text-muted-foreground">
          <Spinner className="text-[14px]" />
          {t('connector.dingtalk.adminPending')}
          <button
            type="button"
            className="grid size-[24px] place-items-center rounded-md border border-border bg-transparent text-muted-foreground outline-none transition-colors duration-150 hover:border-accent hover:text-accent focus-visible:outline-[3px] focus-visible:outline-[color-mix(in_srgb,var(--accent)_24%,transparent)] focus-visible:outline-offset-[2px]"
            aria-label={t('connector.dingtalk.adminPendingCopyTitle')}
            title={t('connector.dingtalk.adminPendingCopyTitle')}
            onClick={() => void handleCopyAdminPending()}
          >
            <ClipboardCopy className="size-[14px]" strokeWidth={1.5} />
          </button>
        </span>
      )}
      {status === 'connected' && isSetup && (
        reconnecting ? (
          <span
            data-testid={`connector-status-badge-${pkg.id}`}
            className="flex flex-none items-center gap-[4px] self-center rounded-full bg-info/10 px-[8px] py-[3px] text-[11px] font-medium leading-[1.4] text-info-text"
          >
            <Spinner className="text-[12px]" />
            {t('connector.card.reconnecting')}
          </span>
        ) : (
          <span
            data-testid={`connector-status-badge-${pkg.id}`}
            className="flex flex-none items-center gap-[4px] self-center rounded-full bg-success/10 px-[8px] py-[3px] text-[11px] font-medium leading-[1.4] text-success"
          >
            <Check className="size-[12px]" strokeWidth={2.5} />
            {t('connector.status.connected')}
          </span>
        )
      )}
      {status === 'connected' && !isSetup && !showPairPending && (
        <span className="grid flex-none self-center place-items-center">
          {/* The pill is non-interactive backdrop: it fades out (and stops
              catching the pointer) as soon as the card is hovered or holds
              keyboard focus, revealing the stacked disconnect button. */}
          {reconnecting ? (
            <span
              data-testid={`connector-status-badge-${pkg.id}`}
              className="col-start-1 row-start-1 inline-flex items-center gap-[4px] rounded-full bg-info/10 px-[8px] py-[3px] text-[11px] font-medium leading-[1.4] text-info-text transition-opacity duration-[450ms] pointer-events-none group-hover:opacity-0 group-focus-within:opacity-0"
            >
              <Spinner className="text-[12px]" />
              {t('connector.card.reconnecting')}
            </span>
          ) : (
            <span
              data-testid={`connector-status-badge-${pkg.id}`}
              className="col-start-1 row-start-1 inline-flex items-center gap-[4px] rounded-full bg-success/10 px-[8px] py-[3px] text-[11px] font-medium leading-[1.4] text-success transition-opacity duration-[450ms] pointer-events-none group-hover:opacity-0 group-focus-within:opacity-0"
            >
              <Check className="size-[12px]" strokeWidth={2.5} />
              {t('connector.status.connected')}
            </span>
          )}
          <button
            type="button"
            data-testid={`connector-card-disconnect-${pkg.id}`}
            aria-label={t('connector.card.disconnect')}
            className="col-start-1 row-start-1 inline-flex items-center rounded-md border border-destructive/40 bg-transparent px-[8px] py-[3px] text-[12px] font-medium leading-[1.4] text-destructive opacity-0 outline-none transition-opacity duration-[450ms] pointer-events-none hover:bg-destructive/10 focus-visible:bg-destructive/10 group-hover:pointer-events-auto group-hover:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:outline-[3px] focus-visible:outline-[color-mix(in_srgb,var(--destructive)_24%,transparent)] focus-visible:outline-offset-[2px]"
            onClick={onDisconnectRequest}
          >
            {t('connector.card.disconnect')}
          </button>
        </span>
      )}
      {status === 'connected' && !isSetup && showPairPending && (
        <span className="relative flex-none self-center">
          {/* POO-578 U7 (PAIR-14, 复审 P2): the amber button is CONSTANT and
              owns the slot's width — the destructive disconnect is ABSOLUTELY
              positioned to its left and occupies NOTHING while hidden, so the
              unclaimed card never squeezes the one-liner (定稿图
              final-wecom-unpaired-hover-zoom: hover reveals 断开连接 beside
              the amber button, which does not move). */}
          <button
            type="button"
            data-testid={`connector-card-disconnect-${pkg.id}`}
            aria-label={t('connector.card.disconnect')}
            className="absolute top-1/2 right-full mr-[8px] inline-flex -translate-y-1/2 items-center whitespace-nowrap rounded-md border border-destructive/40 bg-surface px-[8px] py-[3px] text-[12px] font-medium leading-[1.4] text-destructive opacity-0 outline-none transition-opacity duration-[450ms] pointer-events-none hover:bg-destructive/10 focus-visible:bg-destructive/10 group-hover:pointer-events-auto group-hover:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:outline-[3px] focus-visible:outline-[color-mix(in_srgb,var(--destructive)_24%,transparent)] focus-visible:outline-offset-[2px]"
            onClick={onDisconnectRequest}
          >
            {t('connector.card.disconnect')}
          </button>
          <button
            type="button"
            data-testid={`connector-card-pair-${pkg.id}`}
            className="inline-flex items-center whitespace-nowrap rounded-md border border-info/30 bg-info/10 px-[10px] py-[4px] text-[12px] font-semibold leading-[1.4] text-info-text"
            onClick={onRequestPairing}
          >
            {t('connector.card.pairPending')}
          </button>
        </span>
      )}
    </div>
  )
}
