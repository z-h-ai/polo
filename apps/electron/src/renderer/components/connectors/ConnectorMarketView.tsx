/**
 * POO-486 U0 — the connector market (「连接器」tab body).
 *
 * POO-512 U2: the grid renders from CONNECTOR_PACKAGES (the per-bundle
 * declarations) in auto-rows-fr rows — every card in a row stretches to the
 * tallest one, so the four cards keep equal heights whatever a card shows
 * (hint line, amber pair button). Disconnecting is CONFIRMED: the card only
 * raises onDisconnectRequest; this view owns the useConfirmDialog ask whose
 * body sentence is picked by the package's declared capabilities
 * (data+messaging → 对话会停+不再读资料; messaging only → 对话会停; data
 * only → 不再读资料) and whose failure keeps the dialog open with one
 * honest sentence. A focus request (connectorFocusAtom, U3 producers) scrolls
 * the target card into view and moves keyboard focus to it.
 *
 * POO-578 U7: the pairing-code dialog (ConnectorPairingDialog) is hosted HERE
 * — its auto-raise/refresh/settle state machine lives in
 * useConnectorPairingPrompt, and an unclaimed connected card's amber button
 * re-opens it through openPairing. The WeCom manual credentials modal is gone
 * (U6): wecom「+」runs the QR pairing flow directly.
 *
 * Page chrome follows the confirmed picture: heading + subtitle + space
 * small-print, two-column card grid, privacy line pinned to the bottom. All
 * copy is i18n (`connector.*`); layout keeps the workbench container
 * discipline (1260px canvas, 44px side padding).
 */

import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { useAtomValue } from 'jotai'
import { CONNECTOR_PACKAGES, type ConnectorId, type ConnectorPackage } from '@polo-ai/shared/connectors'
import { connectorFocusAtom } from '@/atoms/tab-browser'
import { useConfirmDialog } from '@/components/ui/confirm-dialog'
import { useConnectors } from '@/hooks/useConnectors'
import { useConnectorPairingPrompt } from '@/hooks/useConnectorPairingPrompt'
import { ConnectCard } from './ConnectCard'
import { ConnectorPairingDialog } from './ConnectorPairingDialog'
import { WechatConnectModal } from './WechatConnectModal'

export function ConnectorMarketView() {
  const { t } = useTranslation()
  const { instances, connect, disconnect } = useConnectors()
  const pairing = useConnectorPairingPrompt(instances)
  const { requestConfirm, confirmElement } = useConfirmDialog()
  const focusSignal = useAtomValue(connectorFocusAtom)
  const [wechatModalOpen, setWechatModalOpen] = useState(false)

  const instanceOf = (id: ConnectorId) =>
    instances.find(row => row.connectorId === id) ?? null

  // POO-512 U2: a focus request (id + monotonic seq) scrolls the target card
  // into view and moves keyboard focus to it (the card root is focusable).
  useEffect(() => {
    if (!focusSignal.connectorId || focusSignal.seq === 0) return
    const card = document.querySelector<HTMLElement>(`[data-connector-id="${focusSignal.connectorId}"]`)
    card?.scrollIntoView({ block: 'center' })
    card?.focus({ preventScroll: true })
  }, [focusSignal])

  const handleConnect = async (id: ConnectorId): Promise<void> => {
    try {
      await connect(id)
      // POO-486 U2: Feishu's authorization page opens in POLO'S OWN window —
      // tell the user where to look while the card spins「正在连接」.
      if (id === 'feishu') toast.info(t('connector.feishu.authorizeOpening'))
      // POO-486 U3: DingTalk's device-code page opens in Polo's window too;
      // when the org hasn't enabled CLI access yet the card shows the
      // explicit「等待管理员确认」line by itself (approval auto-flips the
      // card green through the same polling).
      if (id === 'dingtalk') toast.info(t('connector.dingtalk.authorizeOpening'))
      // POO-486 U3 (真机重设计): the WeCom QR pairing wizard opens in Polo's
      // window as well — the user scans, taps 一键创建 on their phone, and
      // the card flips green with zero manual credentials.
      if (id === 'wecom') toast.info(t('connector.wecom.authorizeOpening'))
    } catch {
      // The card keeps/returns its previous state; surface the failure
      // honestly (never a fabricated green). The next push or refresh
      // re-syncs the view. POO-578 U6: the manual-credential copy is gone
      // with the path — a synchronous wecom failure states the plain family.
      if (id === 'feishu') toast.error(t('connector.feishu.connectFailed'))
      else if (id === 'dingtalk') toast.error(t('connector.dingtalk.connectFailed'))
      else if (id === 'wecom') toast.error(t('connector.wecom.connectFailed'))
      // POO-486 U4 wechat: no toast here — the modal owns the error box
      // (the connect only starts from inside the modal), and later failures
      // ride the CHANGED push's lastConnectFailure (useConnectors toasts).
    }
  }

  // POO-512 U2: the disconnect ask. The body sentence is the PACKAGE's
  // declaration (never per-id branching): both capabilities → both harms,
  // messaging only → the conversation stops, data only → the reading stops.
  const handleDisconnectRequest = (pkg: ConnectorPackage): void => {
    const bodyKey = pkg.capabilities.data && pkg.capabilities.messaging
      ? 'connector.disconnect.bodyDataAndChat'
      : pkg.capabilities.messaging
        ? 'connector.disconnect.bodyChatOnly'
        : 'connector.disconnect.bodyDataOnly'
    void (async () => {
      await requestConfirm({
        testId: 'connector-disconnect-confirm',
        title: t('connector.disconnect.title', { name: t(pkg.nameKey) }),
        description: t(bodyKey, { name: t(pkg.nameKey) }),
        confirmLabel: t('connector.disconnect.confirm'),
        cancelLabel: t('connector.disconnect.cancel'),
        destructive: true,
        onConfirm: async () => {
          try {
            await disconnect(pkg.id)
          } catch {
            // A failed disconnect keeps the card connected and the dialog
            // open (deliberate retry) — stated in one plain sentence.
            throw new Error(t('connector.disconnect.failed'))
          }
        },
      })
    })()
  }

  return (
    <div className="h-full min-h-0 overflow-y-auto" data-testid="connector-market-view">
      <div className="mx-auto flex min-h-full w-full max-w-[1260px] flex-col px-[44px] pb-[46px] pt-[40px]">
        <h1 className="m-0 text-[22px] font-bold leading-[1.3] tracking-[-0.03em] text-foreground">
          {t('connector.market.title')}
        </h1>
        <p className="m-0 mt-[8px] text-[13px] leading-[1.5] text-muted-foreground">
          {t('connector.market.subtitle')}
        </p>
        <p className="m-0 mt-[4px] text-[12px] leading-[1.5] text-muted-foreground">
          {t('connector.market.spaceNote')}
        </p>

        <div className="mt-[28px] grid auto-rows-fr grid-cols-1 gap-[16px] min-[761px]:grid-cols-2">
          {CONNECTOR_PACKAGES.map(pkg => (
            <ConnectCard
              key={pkg.id}
              pkg={pkg}
              instance={instanceOf(pkg.id)}
              onConnect={() => {
                // WeChat rides its own modal (U0 stub flow); WeCom「+」runs
                // the QR pairing flow DIRECTLY (POO-486 真机重设计 — the
                // official「扫码接入智能机器人」channel); every other bundle
                // connects straight away.
                if (pkg.id === 'wechat') setWechatModalOpen(true)
                else void handleConnect(pkg.id)
              }}
              onRequestPairing={() => pairing.openPairing(pkg.id)}
              onDisconnect={() => void handleDirectDisconnect(pkg.id, disconnect)}
              onDisconnectRequest={() => handleDisconnectRequest(pkg)}
            />
          ))}
        </div>

        <p className="m-0 mt-auto pt-[56px] text-center text-[12px] leading-[1.5] text-muted-foreground">
          {t('connector.market.privacy')}
        </p>
      </div>

      {confirmElement}

      <WechatConnectModal
        open={wechatModalOpen}
        onOpenChange={setWechatModalOpen}
        instance={instanceOf('wechat')}
        onConnect={() => handleConnect('wechat')}
      />

      <ConnectorPairingDialog
        open={pairing.activeConnectorId !== null}
        onOpenChange={(next) => { if (!next) pairing.closePairing() }}
        connectorName={pairing.activeConnectorId
          ? t(CONNECTOR_PACKAGES.find(pkg => pkg.id === pairing.activeConnectorId)?.nameKey ?? '')
          : ''}
        code={pairing.code}
        expiresAt={pairing.expiresAt}
      />
    </div>
  )
}

/** Connecting-card cancel / any direct disconnect: no confirm, view re-syncs. */
async function handleDirectDisconnect(
  id: ConnectorId,
  disconnect: (id: ConnectorId) => Promise<void>,
): Promise<void> {
  try {
    await disconnect(id)
  } catch {
    // Same posture as connect failures: the view re-syncs from the store.
  }
}
