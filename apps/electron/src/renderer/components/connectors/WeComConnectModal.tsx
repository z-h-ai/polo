/**
 * POO-486 U3 — the WeCom (企业微信) smart-robot connect modal.
 *
 * 居中模态 (the WechatConnectModal shell discipline: real Dialog family,
 * product-face shell, width ≤ 320): an explanation + the「去企业微信创建
 * 机器人」guide link + BotID / Secret inputs (SettingsSecretInput) + an
 * OPTIONAL doc-interface address (the robot's official doc MCP endpoint,
 * 7-day authorization), then the LarkConnectDialog Test→Save gate — Save
 * stays disabled until the credential handshake passes, and Save IS the
 * connect (保存即测即存: credentials persist main-side, the long connection
 * starts, the card flips green).
 *
 * 卡小字 states the read boundary plainly: the robot can only read what it
 * was authorized for; company-wide docs need an admin-configured app.
 */

import * as React from 'react'
import { Check, ExternalLink, X } from 'lucide-react'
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
import { SettingsSecretInput } from '@/components/settings'
import { clientWorkbenchDialogClassName, clientWorkbenchOverlayClassName, clientWorkbenchPrimaryClassName } from '@/components/ui/client-workbench'
import type { ConnectionInstance } from '@polo-ai/shared/connectors'

interface WeComConnectModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The wecom instance of the current scope; null = idle. */
  instance: ConnectionInstance | null | undefined
  /**
   * Starts the connect flow WITH the (already tested) credentials — Save IS
   * the connect (保存即测即存).
   */
  onConnect: (credentials: { botId: string; secret: string; docMcpUrl?: string }) => Promise<void>
}

/** How long the connected state lingers before the modal auto-closes. */
const CONNECTED_LINGER_MS = 1_200

/**
 * P2: the save/connect failures arrive as error CODES (e.g.
 * CONNECTORS_WECOM_CREDENTIALS_REQUIRED) — map them to the human i18n copy
 * instead of rendering the code itself.
 */
function wecomConnectErrorKey(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes('CREDENTIALS')) return 'connector.wecom.credentialsRequired'
  return 'connector.wecom.connectFailed'
}

/**
 * The official gateway's raw failure text ("invalid bot_id or secret, hint:
 * [ … ], from ip: …") is developer diagnostics, not user copy — render the
 * human family line instead (the raw text stays available as the tooltip).
 */
function wecomTestDisplayKey(rawError: string): string {
  if (/network|timeout|unreachable|ECONN|socket|DNS|fetch/i.test(rawError)) {
    return 'connector.modal.wecom.errNetwork'
  }
  return 'connector.modal.wecom.testFailed'
}

type TestResult =
  | { state: 'idle' }
  | { state: 'testing' }
  | { state: 'success' }
  | { state: 'error'; error: string; raw?: string }

export function WeComConnectModal({ open, onOpenChange, instance, onConnect }: WeComConnectModalProps) {
  const { t } = useTranslation()
  const status = instance?.status === 'connecting' || instance?.status === 'connected' ? instance.status : 'idle'
  const [botId, setBotId] = React.useState('')
  const [secret, setSecret] = React.useState('')
  const [docMcpUrl, setDocMcpUrl] = React.useState('')
  const [saving, setSaving] = React.useState(false)
  const [test, setTest] = React.useState<TestResult>({ state: 'idle' })

  React.useEffect(() => {
    if (!open) {
      setBotId('')
      setSecret('')
      setDocMcpUrl('')
      setTest({ state: 'idle' })
      setSaving(false)
    }
  }, [open])

  // Connected: linger briefly so the green state registers, then close —
  // the WhatsApp/Wechat modal rhythm.
  React.useEffect(() => {
    if (!open || status !== 'connected') return
    const timer = window.setTimeout(() => onOpenChange(false), CONNECTED_LINGER_MS)
    return () => window.clearTimeout(timer)
  }, [open, status, onOpenChange])

  const ready = botId.trim().length > 0 && secret.trim().length > 0
  const busy = saving || status === 'connecting'

  const handleTest = async (): Promise<void> => {
    if (!ready) return
    setTest({ state: 'testing' })
    try {
      const result = await window.electronAPI.connectorsTestWecom({
        botId: botId.trim(),
        secret: secret.trim(),
        ...(docMcpUrl.trim() ? { docMcpUrl: docMcpUrl.trim() } : {}),
      })
      if (result.success) {
        setTest({ state: 'success' })
      } else {
        const raw = result.error || ''
        setTest({ state: 'error', error: t(wecomTestDisplayKey(raw)), ...(raw ? { raw } : {}) })
      }
    } catch (err) {
      setTest({ state: 'error', error: err instanceof Error ? err.message : t('connector.modal.wecom.testFailed') })
    }
  }

  const handleSave = async (): Promise<void> => {
    if (!ready || test.state !== 'success') return
    setSaving(true)
    try {
      await onConnect({
        botId: botId.trim(),
        secret: secret.trim(),
        ...(docMcpUrl.trim() ? { docMcpUrl: docMcpUrl.trim() } : {}),
      })
    } catch (err) {
      // A failed save/connect keeps the dialog open with the honest error
      // on the test line (never a fabricated green; inputs stay editable).
      // P2: the code maps to the human copy — never rendered raw.
      setTest({ state: 'error', error: t(wecomConnectErrorKey(err)) })
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid="connector-wecom-modal"
        overlayClassName={clientWorkbenchOverlayClassName}
        className={`${clientWorkbenchDialogClassName} w-[calc(100%-40px)] max-w-[320px] sm:max-w-[320px]`}
      >
        <DialogHeader>
          <DialogTitle>{t('connector.modal.wecom.title')}</DialogTitle>
          <DialogDescription>{t('connector.modal.wecom.description')}</DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-[12px] px-[20px] pb-[20px]">
          {status === 'connected'
            ? (
              <div className="flex items-center gap-[8px] text-[14px] text-success-text">
                <Check className="size-[14px]" strokeWidth={2} />
                <span>{t('connector.status.connected')}</span>
              </div>
            )
            : status === 'connecting'
              ? (
                <div className="flex items-center gap-[8px] text-[14px] text-muted-foreground">
                  <Spinner className="text-[16px]" />
                  <span>{t('connector.modal.wecom.waiting')}</span>
                </div>
              )
              : (
                <>
                  {/* Guide first: how to GET the credentials (official self-service). */}
                  <a
                    href="https://open.work.weixin.qq.com/help2/pc/cat?doc_id=21677"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-[4px] text-[12px] text-primary hover:underline"
                    data-testid="connector-wecom-guide-link"
                  >
                    <ExternalLink className="size-[12px]" strokeWidth={1.5} />
                    {t('connector.modal.wecom.guideLink')}
                  </a>

                  <div>
                    <div className="mb-[4px] text-[11px] text-muted-foreground">{t('connector.modal.wecom.botIdLabel')}</div>
                    <SettingsSecretInput
                      value={botId}
                      onChange={setBotId}
                      placeholder={t('connector.modal.wecom.botIdPlaceholder')}
                      disabled={busy}
                    />
                  </div>

                  <div>
                    <div className="mb-[4px] text-[11px] text-muted-foreground">{t('connector.modal.wecom.secretLabel')}</div>
                    <SettingsSecretInput
                      value={secret}
                      onChange={setSecret}
                      placeholder={t('connector.modal.wecom.secretPlaceholder')}
                      disabled={busy}
                    />
                  </div>

                  <div>
                    <div className="mb-[4px] text-[11px] text-muted-foreground">{t('connector.modal.wecom.docUrlLabel')}</div>
                    <SettingsSecretInput
                      value={docMcpUrl}
                      onChange={setDocMcpUrl}
                      placeholder={t('connector.modal.wecom.docUrlPlaceholder')}
                      disabled={busy}
                    />
                    <p className="m-0 mt-[4px] text-[11px] leading-[1.5] text-muted-foreground">{t('connector.modal.wecom.docUrlHint')}</p>
                  </div>

                  {/* The Test→Save gate (LarkConnectDialog discipline). */}
                  <div className="flex items-center gap-[8px]">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void handleTest()}
                      disabled={!ready || test.state === 'testing' || busy}
                    >
                      {test.state === 'testing' && <Spinner className="mr-[4px] text-[14px]" />}
                      {t('connector.modal.wecom.testConnection')}
                    </Button>
                    {test.state === 'success' && (
                      <span className="inline-flex items-center gap-[4px] text-[11px] text-success-text">
                        <Check className="size-[12px]" />
                        {t('connector.modal.wecom.testOk')}
                      </span>
                    )}
                    {test.state === 'error' && (
                      <span className="inline-flex items-center gap-[4px] text-[11px] text-destructive" title={test.raw}>
                        <X className="size-[12px]" />
                        {test.error}
                      </span>
                    )}
                  </div>

                  {/* 卡小字: the read boundary in plain words. */}
                  <p className="m-0 text-[11px] leading-[1.5] text-muted-foreground">{t('connector.modal.wecom.boundary')}</p>

                  <div className="mt-[4px] flex justify-end">
                    <Button
                      type="button"
                      className={clientWorkbenchPrimaryClassName}
                      onClick={() => void handleSave()}
                      disabled={!ready || test.state !== 'success' || busy}
                    >
                      {busy && <Spinner className="text-[14px]" />}
                      {t('connector.modal.wecom.saveAndConnect')}
                    </Button>
                  </div>
                </>
              )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
