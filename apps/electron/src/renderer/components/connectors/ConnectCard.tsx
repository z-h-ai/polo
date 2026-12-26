/**
 * POO-486 U0 — one market card of the connector catalog (「连接器」tab).
 *
 * Layout follows the user-confirmed picture (market.png): icon chip · name +
 * one-liner (+ optional administrator small-print) · top-right action. The
 * three states: idle = 「+」 outline action (the .card-action shape: 30px,
 * hairline border, hover turns accent), connecting = Spinner + gray text,
 * connected = success-soft green-check badge (click disconnects — the
 * privacy line promises "你可以随时断开连接").
 */

import { Check, ClipboardCopy, ExternalLink, Plus, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Spinner } from '@polo-ai/ui'
import type { ConnectorCatalogEntry } from '@polo-ai/shared/connectors'
import type { ConnectionInstance } from '@polo-ai/shared/connectors'
import { ConnectorBrandIcon } from '@/components/connectors/ConnectorBrandIcon'
import type { ConnectorBrand } from '@/components/connectors/ConnectorBrandIcon'

/** Every catalog bundle is a cloud service with an official brand tile. */
const BRAND_TILES: Partial<Record<ConnectorCatalogEntry['id'], ConnectorBrand>> = {
  feishu: 'feishu',
  dingtalk: 'dingtalk',
  wecom: 'wecom',
  wechat: 'wechat',
}

interface ConnectCardProps {
  entry: ConnectorCatalogEntry
  /** Non-idle instance of this bundle; null/undefined = idle. */
  instance: ConnectionInstance | null | undefined
  onConnect: () => void
  onDisconnect: () => void
  /**
   * POO-486 真机重设计: the secondary「手动填写」entry (WeCom only) — the
   * QR pairing flow is the primary path; users who ALREADY have a robot
   * can open the credentials modal through this instead of scanning.
   */
  onOpenManualEntry?: () => void
}

export function ConnectCard({ entry, instance, onConnect, onDisconnect, onOpenManualEntry }: ConnectCardProps) {
  const { t } = useTranslation()
  const status = instance?.status === 'connecting' || instance?.status === 'connected' ? instance.status : 'idle'
  const brand = BRAND_TILES[entry.id]
  // POO-486 U3 审批卡住态: the DingTalk device-code flow is parked on the
  // admin's one-click CLI-access approval. The card shows an explicit wait
  // line (NOT the plain spinner) plus a copy button with forwardable text —
  // what happened, what the admin needs to read. Approval flips the card
  // green through the SAME polling with no further user action.
  const adminPending = entry.id === 'dingtalk'
    && status === 'connecting'
    && instance?.error === 'admin_pending'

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
      data-testid={`connector-card-${entry.id}`}
      data-status={status}
      className="flex items-center gap-[14px] rounded-2xl border border-border bg-surface p-[16px] client-material-card transition-colors duration-150 hover:border-foreground-20"
    >
      {brand && <ConnectorBrandIcon platform={brand} />}

      <div className="min-w-0 flex-1">
        <h3 className="m-0 text-[15px] font-semibold leading-[1.4] text-foreground">{t(entry.nameKey)}</h3>
        <p className="m-0 mt-[2px] truncate text-[13px] leading-[1.5] text-muted-foreground">{t(entry.taglineKey)}</p>
        {entry.adminNoteKey && (
          <p className="m-0 mt-[3px] truncate text-[11px] leading-[1.5] text-muted-foreground">{t(entry.adminNoteKey)}</p>
        )}
      </div>

      {status === 'idle' && (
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
          {t('common.connecting')}
          {/* POO-486 真机打磨（Today 的重开机制）: the auth window may be
              closed by accident mid-flow — for the auth-window connectors a
              second connect click re-opens the SAME authorization page (the
              handler detects the live session and navigates the window; no
              error, no new session). wecom/wechat use in-app modals instead,
              so the affordance is only for the two window-based flows. */}
          {(brand === 'feishu' || brand === 'dingtalk') && (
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
      {status === 'connected' && (
        <button
          type="button"
          className="grid size-[30px] flex-none place-items-center self-center rounded-md bg-success/10 text-success outline-none transition-colors duration-150 hover:bg-success/15 focus-visible:outline-[3px] focus-visible:outline-[color-mix(in_srgb,var(--success)_24%,transparent)] focus-visible:outline-offset-[2px]"
          aria-label={t('connector.card.disconnect')}
          title={t('connector.card.disconnect')}
          onClick={onDisconnect}
        >
          <Check className="size-[16px]" strokeWidth={2} />
        </button>
      )}
    </div>
  )
}
