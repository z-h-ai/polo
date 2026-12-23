/**
 * POO-486 U0 — the connector market (「连接器」tab body).
 *
 * Follows the user-confirmed picture (market.png): page heading
 * 「我需要了解你，才能帮助你」 + subtitle + space-independence small-print,
 * a two-column card grid of the 8 built-in bundles, and the privacy line
 * pinned to the page bottom. All copy is i18n (`connector.*`); layout keeps
 * the workbench container discipline (1260px canvas, 44px side padding).
 *
 * State comes from useConnectors (LOCAL_ONLY RPC + push); this view holds no
 * business logic — U0 connect = local instance state flip (main-side stub).
 */

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { CONNECTOR_CATALOG, isFolderConnectorId, type ConnectorId } from '@polo-ai/shared/connectors'
import { useConnectors } from '@/hooks/useConnectors'
import { ConnectCard } from './ConnectCard'
import { WechatConnectModal } from './WechatConnectModal'
import { WeComConnectModal } from './WeComConnectModal'

export function ConnectorMarketView() {
  const { t } = useTranslation()
  const { instances, connect, disconnect } = useConnectors()
  const [wechatModalOpen, setWechatModalOpen] = useState(false)
  const [wecomModalOpen, setWecomModalOpen] = useState(false)

  const instanceOf = (id: ConnectorId) =>
    instances.find(row => row.connectorId === id) ?? null

  const handleConnect = async (id: ConnectorId): Promise<void> => {
    try {
      // POO-486 U1: 其他文件夹 first asks WHICH directory to connect — the
      // existing native folder dialog; a cancel aborts the connect quietly.
      let folderPath: string | undefined
      if (id === 'folder-custom') {
        const picked = await window.electronAPI?.openFolderDialog?.()
        if (!picked) return
        folderPath = picked
      }
      await connect(id, folderPath ? { folderPath } : undefined)
      // POO-486 U2: Feishu's authorization happens in the SYSTEM browser —
      // tell the user where to go while the card spins「正在连接」.
      if (id === 'feishu') toast.info(t('connector.feishu.authorizeOpening'))
      // POO-486 U3: DingTalk's device-code page ALSO opens in the system
      // browser; when the org hasn't enabled CLI access yet the card shows
      // the explicit「等待管理员确认」line by itself (approval auto-flips
      // the card green through the same polling).
      if (id === 'dingtalk') toast.info(t('connector.dingtalk.authorizeOpening'))
      // POO-486 U1: folders connect through a reachability probe; on macOS
      // the FIRST access puts up the system authorization dialog (TCC).
      if (isFolderConnectorId(id)) toast.info(t('connector.folder.authorizeHint'))
    } catch (error) {
      // The card keeps/returns its previous state; surface the failure
      // honestly (never a fabricated green). The next push or refresh
      // re-syncs the view.
      if (id === 'feishu') toast.error(t('connector.feishu.connectFailed'))
      else if (id === 'dingtalk') toast.error(t('connector.dingtalk.connectFailed'))
      else if (id === 'wecom') {
        // U3: a connect without saved credentials fails closed before the
        // card spins — point back at the modal (说人话).
        const message = error instanceof Error ? error.message : ''
        toast.error(message.includes('CREDENTIALS')
          ? t('connector.wecom.credentialsRequired')
          : t('connector.wecom.connectFailed'))
      }
      // POO-486 U4 wechat: no toast here — the modal owns the error box
      // (the connect only starts from inside the modal), and later failures
      // ride the CHANGED push's lastConnectFailure (useConnectors toasts).
    }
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

        <div className="mt-[28px] grid grid-cols-1 gap-[16px] min-[761px]:grid-cols-2">
          {CONNECTOR_CATALOG.map(entry => (
            <ConnectCard
              key={entry.id}
              entry={entry}
              instance={instanceOf(entry.id)}
              onConnect={() => {
                // WeChat rides its own modal (U0 stub flow); WeCom rides the
                // U3 credentials modal; every other bundle connects straight
                // away.
                if (entry.id === 'wechat') setWechatModalOpen(true)
                else if (entry.id === 'wecom') setWecomModalOpen(true)
                else void handleConnect(entry.id)
              }}
              onDisconnect={() => void handleDisconnect(entry.id, disconnect)}
            />
          ))}
        </div>

        <p className="m-0 mt-auto pt-[56px] text-center text-[12px] leading-[1.5] text-muted-foreground">
          {t('connector.market.privacy')}
        </p>
      </div>

      <WechatConnectModal
        open={wechatModalOpen}
        onOpenChange={setWechatModalOpen}
        instance={instanceOf('wechat')}
        onConnect={() => handleConnect('wechat')}
      />

      <WeComConnectModal
        open={wecomModalOpen}
        onOpenChange={setWecomModalOpen}
        instance={instanceOf('wecom')}
        onConnect={async (credentials) => {
          // 保存即测即存: the handshake already passed in the modal; Save
          // persists the credentials main-side AND starts the connection.
          await connect('wecom', { wecomCredentials: credentials })
          toast.info(t('connector.modal.wecom.waiting'))
        }}
      />
    </div>
  )
}

async function handleDisconnect(
  id: ConnectorId,
  disconnect: (id: ConnectorId) => Promise<void>,
): Promise<void> {
  try {
    await disconnect(id)
  } catch {
    // Same posture as connect failures: the view re-syncs from the store.
  }
}
