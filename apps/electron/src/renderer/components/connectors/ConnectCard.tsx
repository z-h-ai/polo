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

import { ArrowDownToLine, Check, ClipboardCopy, FolderOpen, FolderPlus, Monitor, Plus, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Spinner } from '@polo-ai/ui'
import type { ConnectorCatalogEntry } from '@polo-ai/shared/connectors'
import type { ConnectionInstance } from '@polo-ai/shared/connectors'
import larkIcon from '@/assets/messaging-icons/lark.svg'

/** Brand marks keep their official colors (品牌色不参与 currentColor). */
const BRAND_GLYPHS: Partial<Record<ConnectorCatalogEntry['id'], { glyph: string; color: string }>> = {
  dingtalk: { glyph: '钉', color: '#007FFF' }, // uio3-exempt: 钉钉品牌色
  wecom: { glyph: '企', color: '#3B7BF6' }, // uio3-exempt: 企业微信品牌色
  wechat: { glyph: '微', color: '#07C160' }, // uio3-exempt: 微信品牌色
}

interface ConnectCardProps {
  entry: ConnectorCatalogEntry
  /** Non-idle instance of this bundle; null/undefined = idle. */
  instance: ConnectionInstance | null | undefined
  onConnect: () => void
  onDisconnect: () => void
}

export function ConnectCard({ entry, instance, onConnect, onDisconnect }: ConnectCardProps) {
  const { t } = useTranslation()
  const status = instance?.status === 'connecting' || instance?.status === 'connected' ? instance.status : 'idle'
  const brand = BRAND_GLYPHS[entry.id]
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
      <span
        aria-hidden
        className="grid size-[42px] flex-none place-items-center overflow-hidden rounded-[13px] bg-[var(--accent-soft)] text-accent"
      > {/* uio3-exempt: Q14-A 应用图标 tile，13px 角是图标形状组成部分 */}
        {entry.id === 'feishu' && <img src={larkIcon} alt="" className="size-full" />}
        {brand && (
          <span className="text-[20px] font-bold leading-none" style={{ color: brand.color }}>{brand.glyph}</span>
        )}
        {!brand && entry.id !== 'feishu' && (
          <>
            {entry.id === 'folder-downloads' && <ArrowDownToLine className="size-[20px]" strokeWidth={1.5} />}
            {entry.id === 'folder-desktop' && <Monitor className="size-[20px]" strokeWidth={1.5} />}
            {entry.id === 'folder-documents' && <FolderOpen className="size-[20px]" strokeWidth={1.5} />}
            {entry.id === 'folder-custom' && <FolderPlus className="size-[20px]" strokeWidth={1.5} />}
          </>
        )}
      </span>

      <div className="min-w-0 flex-1">
        <h3 className="m-0 text-[15px] font-semibold leading-[1.4] text-foreground">{t(entry.nameKey)}</h3>
        <p className="m-0 mt-[2px] truncate text-[13px] leading-[1.5] text-muted-foreground">{t(entry.taglineKey)}</p>
        {entry.adminNoteKey && (
          <p className="m-0 mt-[3px] truncate text-[11px] leading-[1.5] text-muted-foreground">{t(entry.adminNoteKey)}</p>
        )}
      </div>

      {status === 'idle' && (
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
          {t('common.connecting')}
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
