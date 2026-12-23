/**
 * POO-486 U0 — the WeChat connect modal (「连接微信」).
 *
 * UI + local state flip ONLY: the「打开微信授权页面」action starts the U0
 * stub connect (the handler flips the local instance to 'connecting' and
 * simulates the handshake green after 2s) — the real WeChat channel arrives
 * with U4, at which point this modal aligns the WhatsAppConnectDialog state
 * machine (starting → show_qr → connected → error) and the stub action
 * becomes the real authorization handoff.
 *
 * Dialog discipline: real Dialog family, product-face shell
 * (clientWorkbenchDialogClassName), width ≤ 320, ONE accent primary button.
 */

import * as React from 'react'
import { Check } from 'lucide-react'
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
import type { ConnectionInstance } from '@polo-ai/shared/connectors'

interface WechatConnectModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The wechat instance of the current scope; null = idle. */
  instance: ConnectionInstance | null | undefined
  /** Starts the connect flow (U0 stub). */
  onConnect: () => Promise<void>
}

/** How long the connected state lingers before the modal auto-closes. */
const CONNECTED_LINGER_MS = 1_200

export function WechatConnectModal({ open, onOpenChange, instance, onConnect }: WechatConnectModalProps) {
  const { t } = useTranslation()
  const status = instance?.status === 'connecting' || instance?.status === 'connected' ? instance.status : 'idle'
  const [starting, setStarting] = React.useState(false)

  React.useEffect(() => {
    if (!open) setStarting(false)
  }, [open])

  // Connected: linger briefly so the green state registers, then close —
  // the WhatsAppConnectDialog rhythm.
  React.useEffect(() => {
    if (!open || status !== 'connected') return
    const timer = window.setTimeout(() => onOpenChange(false), CONNECTED_LINGER_MS)
    return () => window.clearTimeout(timer)
  }, [open, status, onOpenChange])

  const waiting = starting || status === 'connecting'

  const handleOpenAction = async (): Promise<void> => {
    if (waiting) return
    setStarting(true)
    try {
      await onConnect()
    } finally {
      setStarting(false)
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
          {status === 'connected'
            ? (
              <div className="flex items-center gap-[8px] text-[14px] text-success-text">
                <Check className="size-[14px]" strokeWidth={2} />
                <span>{t('connector.status.connected')}</span>
              </div>
            )
            : waiting
              ? (
                <div className="flex items-center gap-[8px] text-[14px] text-muted-foreground">
                  <Spinner className="text-[16px]" />
                  <span>{t('connector.modal.wechat.waiting')}</span>
                </div>
              )
              : null}

          {status !== 'connected' && (
            <div className="mt-[4px] flex justify-end">
              <Button
                type="button"
                className={clientWorkbenchPrimaryClassName}
                onClick={() => void handleOpenAction()}
                disabled={waiting}
              >
                {t('connector.modal.wechat.openAction')}
              </Button>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
