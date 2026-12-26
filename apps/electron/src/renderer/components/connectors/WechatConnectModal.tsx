/**
 * POO-486 U4 — the WeChat connect modal (「连接微信」), driving the REAL
 * ClawBot/iLink pairing flow.
 *
 * State machine mirrors WhatsAppConnectDialog: starting → show_qr →
 * (scaned) → connected → error. Opening the modal does NOT start anything
 * itself — the host calls `onConnect()` (market: the connectors CONNECT
 * handler → gateway startWechatConnect; Settings: the startWechatConnect
 * RPC). The pairing QR arrives on the WECHAT_UI_EVENT broadcast, filtered
 * by the active workspace at the dialog boundary (same discipline as the
 * WhatsApp dialog).
 *
 * The QR renders from the official image URL when present, falling back to
 * encoding the raw token locally. `scaned` shows "已扫码，请在手机上确认";
 * an expired QR refetches server-side and the fresh `qr` event re-renders.
 * Connected lingers 1.2s, then auto-closes — the WhatsApp rhythm.
 *
 * Boundary copy discipline: this channel carries ONLY the user↔Polo bot
 * conversation. Nothing here may imply reading the user's other chats,
 * Moments or contacts.
 */

import * as React from 'react'
import { Check } from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import { useTranslation } from 'react-i18next'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Spinner } from '@polo-ai/ui'
import { clientWorkbenchDialogClassName, clientWorkbenchOverlayClassName, clientWorkbenchPrimaryClassName } from '@/components/ui/client-workbench'
import { useActiveWorkspace } from '@/context/AppShellContext'
import type { ConnectionInstance } from '@polo-ai/shared/connectors'
import type { WechatUiEvent } from '../../../shared/types'

interface WechatConnectModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The wechat instance of the current scope; used only for the initial hint. */
  instance: ConnectionInstance | null | undefined
  /** Starts the connect flow (gateway-side). */
  onConnect: () => Promise<void> | void
}

/** How long the connected state lingers before the modal auto-closes. */
const CONNECTED_LINGER_MS = 1_200

/**
 * P2: gateway `unavailable` reasons → the same failure-family keys the
 * market toast map uses. The raw gateway message is never rendered — the
 * i18n copy is the honest, translated sentence.
 */
function wechatFailureKeyFromReason(reason: string): string {
  if (reason === 'qr_exhausted') return 'connector.wechat.fail.timeout'
  if (reason === 'auth') return 'connector.wechat.fail.authFailed'
  return 'connector.wechat.fail.networkError'
}

/**
 * P2: the connect START failures arrive as error CODES (e.g.
 * CONNECTORS_WECHAT_UNAVAILABLE) — map them to human i18n copy instead of
 * rendering the code itself.
 */
function wechatStartErrorKey(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes('WECHAT_UNAVAILABLE')) return 'connector.wechat.unavailable'
  if (message.includes('SCOPE_REQUIRED')) return 'connector.wechat.unavailable'
  return 'connector.wechat.fail.networkError'
}

type Phase =
  | { kind: 'idle' }
  | { kind: 'starting' }
  | { kind: 'show_qr'; qrcodeUrl: string; qrcode: string }
  | { kind: 'scaned' }
  | { kind: 'connected' }
  | { kind: 'error'; message: string }

export function WechatConnectModal({ open, onOpenChange, instance, onConnect }: WechatConnectModalProps) {
  const { t } = useTranslation()
  const activeWorkspace = useActiveWorkspace()
  const activeWorkspaceId = activeWorkspace?.id
  const [phase, setPhase] = React.useState<Phase>({ kind: 'idle' })
  const [starting, setStarting] = React.useState(false)

  React.useEffect(() => {
    if (!open || !activeWorkspaceId) return
    // The main process broadcasts WeChat UI events to every renderer; only
    // THIS workspace's flow may paint here (WhatsApp dialog discipline).
    const off = window.electronAPI.onWechatEvent(({ workspaceId, event }) => {
      if (workspaceId !== activeWorkspaceId) return
      handleEvent(event)
    })
    return off
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, activeWorkspaceId])

  // Freshly opened → kick the flow off through the host's connect path.
  React.useEffect(() => {
    if (!open) {
      setPhase({ kind: 'idle' })
      setStarting(false)
      return
    }
    if (phase.kind !== 'idle') return
    // An already-connecting instance re-opens straight into the wait view.
    if (instance?.status === 'connecting') {
      setPhase({ kind: 'starting' })
      return
    }
    void startFlow()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  // Connected: linger briefly so the green state registers, then close.
  React.useEffect(() => {
    if (!open || phase.kind !== 'connected') return
    const timer = window.setTimeout(() => onOpenChange(false), CONNECTED_LINGER_MS)
    return () => window.clearTimeout(timer)
  }, [open, phase, onOpenChange])

  const startFlow = async (): Promise<void> => {
    setPhase({ kind: 'starting' })
    setStarting(true)
    try {
      await onConnect()
    } catch (err) {
      // P2: never render the raw error code — map it to the human copy.
      setPhase({ kind: 'error', message: t(wechatStartErrorKey(err)) })
    } finally {
      setStarting(false)
    }
  }

  const handleEvent = (event: WechatUiEvent) => {
    switch (event.type) {
      case 'qr':
        setPhase({ kind: 'show_qr', qrcodeUrl: event.qrcodeUrl, qrcode: event.qrcode })
        return
      case 'qr_status':
        if (event.status === 'scaned') setPhase({ kind: 'scaned' })
        return
      case 'connected':
        setPhase({ kind: 'connected' })
        return
      case 'disconnected':
        if (!event.retriable) {
          setPhase({ kind: 'error', message: t('connector.wechat.fail.authFailed') })
        }
        return
      case 'unavailable':
        // P2: the reason family owns the copy; the raw message is not shown.
        setPhase({ kind: 'error', message: t(wechatFailureKeyFromReason(event.reason)) })
        return
      case 'error':
        setPhase({ kind: 'error', message: t('connector.wechat.fail.networkError') })
        return
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid="connector-wechat-modal"
        overlayClassName={clientWorkbenchOverlayClassName}
        className={`${clientWorkbenchDialogClassName} w-[calc(100%-40px)] max-w-[320px] sm:max-w-[320px]`}
      >
        <DialogHeader>
          <DialogTitle>{t('connector.modal.wechat.title')}</DialogTitle>
          <DialogDescription>{t('connector.modal.wechat.description')}</DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-[12px] px-[20px] pb-[20px]">
          {phase.kind === 'starting' && (
            <div className="flex items-center gap-[8px] py-[8px] text-[14px] text-muted-foreground">
              <Spinner className="text-[16px]" />
              <span>{t('connector.modal.wechat.waiting')}</span>
            </div>
          )}

          {phase.kind === 'show_qr' && (
            <div className="flex flex-col items-center gap-[10px]">
              <div className="rounded-lg bg-white p-[12px]">
                {/* POO-486 真机契约: the iLink pairing QR carries a URL
                    CONTENT (qrcode_url / the raw token fallback) that must be
                    ENCODED into the rendered QR — WeChat scans it directly.
                    It is never an <img src>. */}
                <QRCodeSVG
                  value={phase.qrcodeUrl || phase.qrcode}
                  size={200}
                  level="M"
                  data-testid="connector-wechat-qr-token"
                />
              </div>
              <p className="m-0 text-center text-[13px] leading-[1.5] text-muted-foreground">
                {t('connector.modal.wechat.qrHint')}
              </p>
            </div>
          )}

          {phase.kind === 'scaned' && (
            <div className="flex items-center gap-[8px] py-[8px] text-[14px] text-muted-foreground">
              <Spinner className="text-[16px]" />
              <span>{t('connector.modal.wechat.scaned')}</span>
            </div>
          )}

          {phase.kind === 'connected' && (
            <div className="flex items-center gap-[8px] text-[14px] text-success-text">
              <Check className="size-[14px]" strokeWidth={2} />
              <span>{t('connector.status.connected')}</span>
            </div>
          )}

          {phase.kind === 'error' && (
            <div className="rounded-md border border-destructive/30 bg-destructive/10 p-[10px] text-[13px] leading-[1.5] text-destructive">
              {phase.message}
            </div>
          )}

          {(phase.kind === 'error' || phase.kind === 'idle') && (
            <div className="mt-[4px] flex justify-end">
              <Button
                type="button"
                className={clientWorkbenchPrimaryClassName}
                onClick={() => void startFlow()}
                disabled={starting}
              >
                {t('connector.modal.wechat.retry')}
              </Button>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
