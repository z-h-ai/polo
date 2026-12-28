/**
 * POO-512 U2 — one market card of the connector packages (「连接器」tab),
 * r3 redesign.
 *
 * Layout (workbench r3): top-aligned content (brand tile · name + one-liner)
 * with the action slot self-centered on the right; equal card heights come
 * from the grid's auto-rows-fr, never from card content. The three states:
 * idle = the plain「+」outline action (+ the WeCom manual-entry small link,
 * 裁决 1); connecting = Spinner +「连接中」(+ reopen-auth for the two
 * window flows, + cancel X; the DingTalk admin-pending wait keeps its own
 * copy line), connected = a NON-INTERACTIVE green「✓ 已连接」pill with the
 * disconnect button stacked underneath (same grid cell): hover on the card
 * (group-hover) or keyboard focus (focus-visible) fades the pill out and
 * fades the destructive button in over ~450ms. The button only fires
 * onDisconnectRequest — the HOST owns the confirm dialog; the card never
 * disconnects directly.
 *
 * Messaging cards add two read-only declarations from the package:
 * - firstMessageHint (企微/微信): until the owner's first inbound message
 *   (instance.messaging.firstInboundAt) the one-liner temporarily shows the
 *   hint sentence instead of the tagline.
 * - claim code (认主码位): connected + messaging package + NO owner yet →
 *   the one-time claim code block (IPC optional: U2 only seats it, U6 lands
 *   the real channel — absent/unavailable IPC keeps the block hidden).
 */

import { useEffect, useState } from 'react'
import { Check, ClipboardCopy, ExternalLink, Plus, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Spinner } from '@polo-ai/ui'
import type { ConnectionInstance } from '@polo-ai/shared/connectors'
import type { ConnectorId, ConnectorPackage } from '@polo-ai/shared/connectors'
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
  /**
   * N4（修复轮 2）: the instances ARRAY from the market view — identity
   * changes on every connectors:changed push, so the claim-code seat
   * re-requests its code when the row is rewritten (the void push after the
   * wrong-attempt cap must surface a FRESH code, not deadlock on the old).
   */
  instancesVersion?: unknown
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
   * POO-486 真机重设计 (裁决 1 保留): the secondary「手动填写」entry (WeCom
   * only) — the QR pairing flow is the primary path; users who ALREADY have
   * a robot can open the credentials modal through this instead.
   */
  onOpenManualEntry?: () => void
  /**
   * POO-516 V12 (SETUP-02): 'market' (default) = the market tab card,
   * byte-identical to the pre-V12 render; 'setup' = the first-run window's
   * card — 未连「连接」文字胶囊 / 连接中「正在连接」+取消 / 已连恒绿胶囊，
   * and the claim-code seat, manual entry and first-message hint are hidden.
   */
  variant?: 'market' | 'setup'
}

/**
 * The one-time claim code for a connected-but-unclaimed messaging connector.
 * Returns null while unavailable (no IPC channel yet, an absent/expired code,
 * or a failed fetch) — the caller hides the whole block, never fabricates.
 * The code is refreshed when it expires (expiresAt-driven single timer).
 */
function useClaimCode(connectorId: ConnectorId, enabled: boolean, rowVersion: unknown): string | null {
  const [code, setCode] = useState<string | null>(null)
  useEffect(() => {
    if (!enabled) {
      setCode(null)
      return
    }
    let cancelled = false
    let refreshTimer: ReturnType<typeof setTimeout> | undefined
    const fetchCode = async (): Promise<void> => {
      try {
        // Optional-chain only: the channel is seated in U2 and lands in U6.
        const claimed = await window.electronAPI?.connectorsClaimCode?.(connectorId)
        if (cancelled) return
        if (claimed?.code) {
          setCode(claimed.code)
          const expiresIn = Math.max(0, new Date(claimed.expiresAt).getTime() - Date.now())
          refreshTimer = setTimeout(() => { void fetchCode() }, expiresIn)
        } else {
          setCode(null)
        }
      } catch {
        if (!cancelled) setCode(null)
      }
    }
    void fetchCode()
    return () => {
      cancelled = true
      if (refreshTimer !== undefined) clearTimeout(refreshTimer)
    }
    // N4（修复轮 2）: rowVersion rides the effect deps — every
    // connectors:changed row rewrite (e.g. the void push after the
    // wrong-attempt cap) re-requests the code, so a voided code is replaced
    // instead of dead-locking the seat.
  }, [connectorId, enabled, rowVersion])
  return code
}

export function ConnectCard({ pkg, instance, instancesVersion, onConnect, onDisconnect, onDisconnectRequest, onOpenManualEntry, variant = 'market' }: ConnectCardProps) {
  const { t } = useTranslation()
  const isSetup = variant === 'setup'
  const status = instance?.status === 'connecting' || instance?.status === 'connected' ? instance.status : 'idle'
  const brand = BRAND_TILES[pkg.id]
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

  // POO-512 U2 (认主码位): connected + messaging package + owner not yet
  // known → offer the claim code (hidden whenever the code is unavailable).
  const showClaimCodeSeat = !isSetup && status === 'connected' && messaging !== undefined && instance?.owner === undefined
  const claimCode = useClaimCode(pkg.id, showClaimCodeSeat, instancesVersion)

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
      tabIndex={-1}
      className={status === 'connected' ? `group ${CARD_SHELL}` : CARD_SHELL}
    >
      {brand && <ConnectorBrandIcon platform={brand} />}

      <div className="min-w-0 flex-1">
        <h3 className="m-0 text-[15px] font-semibold leading-[1.4] text-foreground">{t(pkg.nameKey)}</h3>
        <p className="m-0 mt-[2px] truncate text-[13px] leading-[1.5] text-muted-foreground">
          {showFirstMessageHint ? t('connector.card.firstMessageHint') : t(pkg.taglineKey)}
        </p>
        {showClaimCodeSeat && claimCode && (
          <div
            data-testid={`connector-claim-code-${pkg.id}`}
            className="m-0 mt-[8px] rounded-lg border border-border px-[10px] py-[7px]"
          >
            <div className="flex items-center gap-[8px]">
              <span className="text-[11px] leading-[1.5] text-muted-foreground">{t('connector.claim.title')}</span>
              <span className="font-mono text-[13px] font-semibold leading-[1.4] tracking-[0.08em] text-foreground">{claimCode}</span>
            </div>
            <p className="m-0 mt-[2px] text-[11px] leading-[1.5] text-muted-foreground">
              {t('connector.claim.hint', { name: t(pkg.nameKey) })}
            </p>
            <p className="m-0 text-[11px] leading-[1.5] text-muted-foreground">
              {t('connector.claim.note')}
            </p>
          </div>
        )}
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
        <span className="flex flex-none items-center gap-[8px] self-center">
          {onOpenManualEntry && (
            <button
              type="button"
              className="rounded-md px-[6px] py-[4px] text-[11px] leading-none text-muted-foreground outline-none transition-colors duration-150 hover:text-accent focus-visible:outline-[3px] focus-visible:outline-[color-mix(in_srgb,var(--accent)_24%,transparent)] focus-visible:outline-offset-[2px]"
              onClick={onOpenManualEntry}
            >
              {t('connector.card.manualEntry')}
            </button>
          )}
          <button
            type="button"
            className="grid size-[30px] flex-none place-items-center self-center rounded-md border border-border bg-transparent text-muted-foreground outline-none transition-colors duration-150 hover:border-accent hover:text-accent focus-visible:outline-[3px] focus-visible:outline-[color-mix(in_srgb,var(--accent)_24%,transparent)] focus-visible:outline-offset-[2px]"
            aria-label={t('common.connect')}
            onClick={onConnect}
          >
            <Plus className="size-[16px]" strokeWidth={1.5} />
          </button>
        </span>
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
        <span
          data-testid={`connector-status-badge-${pkg.id}`}
          className="flex flex-none items-center gap-[4px] self-center rounded-full bg-success/10 px-[8px] py-[3px] text-[11px] font-medium leading-[1.4] text-success"
        >
          <Check className="size-[12px]" strokeWidth={2.5} />
          {t('connector.status.connected')}
        </span>
      )}
      {status === 'connected' && !isSetup && (
        <span className="grid flex-none self-center place-items-center">
          {/* The pill is non-interactive backdrop: it fades out (and stops
              catching the pointer) as soon as the card is hovered or holds
              keyboard focus, revealing the stacked disconnect button. */}
          <span
            data-testid={`connector-status-badge-${pkg.id}`}
            className="col-start-1 row-start-1 inline-flex items-center gap-[4px] rounded-full bg-success/10 px-[8px] py-[3px] text-[11px] font-medium leading-[1.4] text-success transition-opacity duration-[450ms] pointer-events-none group-hover:opacity-0 group-focus-within:opacity-0"
          >
            <Check className="size-[12px]" strokeWidth={2.5} />
            {t('connector.status.connected')}
          </span>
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
    </div>
  )
}
