/**
 * POO-516 V12 — the first-run SETUP window (SETUP-01).
 *
 * 定案: a Radix Dialog with `modal={false}` — 560px wide, centered, the
 * overlay is TRANSPARENT and never intercepts the pointer, so the user can
 * keep working while it shows (不挡任何操作，可以直接开聊). Every exit —
 * clicking outside, Esc, the × and the 〔继续〕 button — is the SAME exit:
 * the dismissal is recorded (SETUP-05 跳过小窗后不再主动弹), the window
 * closes, and the background first-insight run starts (R2 B1: 继续/跳过都
 * 触发 insightStart — fire-and-forget，失败静默).
 *
 * The body is the 2×2 four-card grid in CONNECTOR_PACKAGES order (飞书 /
 * 企业微信 / 微信 / 钉钉) with the ConnectCard 'setup' variant (SETUP-02:
 * 点「连接」走连接器的连接流程 — the SAME flows as the market, including the
 * WeChat modal and the WeCom QR pairing), followed by the privacy line
 * (reusing connector.market.privacy).
 *
 * POO-578 U7 (PAIR-11): the pairing-code dialog is hosted here TOO — the same
 * useConnectorPairingPrompt state machine as the market. It renders OUTSIDE
 * the setup window's early return: a connect whose green flip lands after the
 * user dismissed the window still surfaces its「最后一步」prompt exactly once.
 *
 * R2 B4/B7 — the inner modals (WeChat connect / the pairing dialog) portal
 * OUTSIDE this content; while one is open the outer window must NOT react to
 * focus movement, outside interaction, or Esc (they belong to the inner
 * modal): onFocusOutside/onInteractOutside/onOpenChange are suppressed while
 * an inner dialog is up (the pairing dialog is caught by the document-level
 * [role="dialog"] scan), Radix's own Escape dismissal is prevented
 * (onEscapeKeyDown), and the single document-level Esc listener ignores Esc
 * while an inner dialog is open — exactly one dismiss source per exit.
 */
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { CONNECTOR_PACKAGES, type ConnectorId, type ConnectorPackage } from '@polo-ai/shared/connectors'
import { Dialog, DialogContent, DialogPortal } from '@/components/ui/dialog'
import { useConnectors } from '@/hooks/useConnectors'
import { useConnectorPairingPrompt } from '@/hooks/useConnectorPairingPrompt'
import { ConnectCard } from '@/components/connectors/ConnectCard'
import { ConnectorPairingDialog } from '@/components/connectors/ConnectorPairingDialog'
import { WechatConnectModal } from '@/components/connectors/WechatConnectModal'
import { useFirstRunSetup } from './useFirstRunSetup'

async function handleDirectDisconnect(
  id: ConnectorId,
  disconnect: (id: ConnectorId) => Promise<void>,
): Promise<void> {
  try {
    await disconnect(id)
  } catch {
    // Same posture as the market view: the instances re-sync from the push.
  }
}

export function FirstRunSetupDialog(): React.ReactNode {
  const { t } = useTranslation()
  const { open, dismiss } = useFirstRunSetup()
  const { instances, connect, disconnect } = useConnectors()
  const pairing = useConnectorPairingPrompt(instances)
  const [wechatModalOpen, setWechatModalOpen] = useState(false)

  const instanceOf = (id: ConnectorId) =>
    instances.find(row => row.connectorId === id) ?? null

  /**
   * R2 B4: whether an INNER dialog (the WeChat connect modal — it portals
   * outside this content, or the POO-578 pairing dialog) is currently open.
   * While true, Esc / focus-outside / outside interaction belong to the INNER
   * modal and must not touch this window (a dismissal here would be the
   * permanent 跳过 — the reviewer's chain-close bug).
   */
  const innerDialogOpen = (): boolean => {
    if (wechatModalOpen || pairing.activeConnectorId !== null) return true
    return Array.from(document.querySelectorAll('[role="dialog"]'))
      .some(el => el.getAttribute('data-testid') !== 'first-run-setup-dialog')
  }

  /** R2 B1: the one exit = record the dismissal + kick the insight run. */
  const exit = (): void => {
    void dismiss()
    // fire-and-forget, silent failure — the run is an enhancement, never a
    // blocker (the handler de-dupes, budget-gates and reports progress).
    void window.electronAPI?.insightStart?.().catch(() => {})
  }

  // R2 B4/B7: the Esc exit stays a document-level bubble listener (the
  // environment-deterministic single source) — but it now IGNORES Esc while
  // an inner dialog is open (that Esc belongs to the inner modal), and
  // Radix's own Escape dismissal is prevented (onEscapeKeyDown below), so
  // one Esc = exactly one dismissal from exactly one source.
  useEffect(() => {
    if (open !== true) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (innerDialogOpen()) return
      event.preventDefault()
      exit()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  })

  const handleConnect = async (id: ConnectorId): Promise<void> => {
    try {
      await connect(id)
      if (id === 'feishu') toast.info(t('connector.feishu.authorizeOpening'))
      if (id === 'dingtalk') toast.info(t('connector.dingtalk.authorizeOpening'))
      if (id === 'wecom') toast.info(t('connector.wecom.authorizeOpening'))
    } catch {
      if (id === 'feishu') toast.error(t('connector.feishu.connectFailed'))
      else if (id === 'dingtalk') toast.error(t('connector.dingtalk.connectFailed'))
      else if (id === 'wecom') toast.error(t('connector.wecom.connectFailed'))
    }
  }

  const pairingDialog = (
    <ConnectorPairingDialog
      open={pairing.activeConnectorId !== null}
      onOpenChange={(next) => { if (!next) pairing.closePairing() }}
      connectorName={pairing.activeConnectorId
        ? t(CONNECTOR_PACKAGES.find(pkg => pkg.id === pairing.activeConnectorId)?.nameKey ?? '')
        : ''}
      code={pairing.code}
    />
  )

  if (open === null || open === false) {
    // PAIR-11: the auto-prompt survives the window's dismissal — the pairing
    // dialog keeps its own portal and renders alone.
    return pairingDialog
  }

  return (
    <Dialog
      modal={false}
      open
      onOpenChange={(next) => {
        // 点外部 / Esc — the SAME exit as × and 〔继续〕 (SETUP-05).
        // R2 B4: while an inner connect modal is open, focus-outside belongs
        // to IT — dismissing here would permanently skip the SETUP window.
        if (next === false && !innerDialogOpen()) exit()
      }}
    >
      <DialogPortal>
        {/* 定案: Radix modal={false} renders NO overlay at all — the page
            behind stays fully interactive (不挡任何操作，遮罩透明不拦指针由
            该模式结构性成立). */}
        <DialogContent
          data-testid="first-run-setup-dialog"
          aria-label={t('home.setup.title')}
          className="w-full max-w-[560px] gap-0 rounded-2xl p-[24px]"
          showCloseButton
          // R2 B4: focus/interaction moving into the INNER modal's portal
          // must not read as「点外部」.
          onFocusOutside={(e) => { if (innerDialogOpen()) e.preventDefault() }}
          onInteractOutside={(e) => { if (innerDialogOpen()) e.preventDefault() }}
          // R2 B7: exactly ONE Esc source — Radix's own escape dismissal is
          // prevented; the document listener above owns the exit.
          onEscapeKeyDown={(e) => { e.preventDefault() }}
        >
          <h2
            data-testid="first-run-setup-title"
            className="m-0 text-[20px] font-bold leading-[1.3] tracking-[-0.01em] text-foreground"
          >
            {t('home.setup.title')}
          </h2>
          <p className="m-0 mt-[6px] text-[13px] leading-[1.5] text-muted-foreground">
            {t('home.setup.subtitle')}
          </p>

          <div className="mt-[18px] grid auto-rows-fr grid-cols-1 gap-[12px] min-[520px]:grid-cols-2">
            {CONNECTOR_PACKAGES.map((pkg: ConnectorPackage) => (
              <ConnectCard
                key={pkg.id}
                pkg={pkg}
                variant="setup"
                instance={instanceOf(pkg.id)}
                onConnect={() => {
                  if (pkg.id === 'wechat') setWechatModalOpen(true)
                  else void handleConnect(pkg.id)
                }}
                onRequestPairing={() => pairing.openPairing(pkg.id)}
                onDisconnect={() => void handleDirectDisconnect(pkg.id, disconnect)}
                onDisconnectRequest={() => {
                  // The setup variant never reveals the disconnect button;
                  // reaching this is a bug — treat it as a no-op ask.
                }}
              />
            ))}
          </div>

          <div className="mt-[18px] flex flex-col items-center gap-[10px]">
            <button
              type="button"
              data-testid="first-run-setup-continue"
              className="rounded-full bg-accent px-[28px] py-[7px] text-[13px] font-medium leading-[1.4] text-accent-foreground outline-none transition-opacity duration-150 hover:opacity-90 focus-visible:outline-[3px] focus-visible:outline-[color-mix(in_srgb,var(--accent)_24%,transparent)] focus-visible:outline-offset-[2px]"
              onClick={() => { exit() }}
            >
              {t('home.setup.continue')}
            </button>
            <p className="m-0 text-center text-[11px] leading-[1.5] text-muted-foreground">
              {t('connector.market.privacy')}
            </p>
          </div>
        </DialogContent>
      </DialogPortal>

      <WechatConnectModal
        open={wechatModalOpen}
        onOpenChange={setWechatModalOpen}
        instance={instanceOf('wechat')}
        onConnect={() => handleConnect('wechat')}
      />

      {pairingDialog}
    </Dialog>
  )
}
