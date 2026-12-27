/**
 * MessagingSessionMenuItem
 *
 * The "Connect Messaging → Telegram / WhatsApp" submenu block shared by
 * SessionMenu (real context/dropdown menus) and the playground preview.
 *
 * Behavior:
 *  - If the target platform isn't connected yet, route the user to the right
 *    setup entry point (WhatsApp opens the connect dialog; Feishu/WeChat —
 *    POO-512 U3 — toast with a「去连接」action that opens the connector tab
 *    focused on that platform's card; Telegram defaults to navigating to
 *    messaging settings + toasting — callers can override that via
 *    `onTelegramNotConfigured`).
 *  - If the platform is connected, dispatch `messagingDialogAtom` with a
 *    pairing-code dialog and kick off `generateMessagingPairingCode`.
 *
 * Renders the `<Sub>` block only — the caller decides placement and
 * separators. Reads menu primitives from `useMenuComponents()` so it works
 * identically inside a DropdownMenu or ContextMenu.
 */

import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { useSetAtom } from 'jotai'
import { MessageSquare } from 'lucide-react'
import { toast } from 'sonner'
import type { TFunction } from 'i18next'
import { navigate, routes } from '@/lib/navigate'
import { useMenuComponents } from '@/components/ui/menu-context'
import { messagingDialogAtom } from '@/atoms/messaging'
import { openConnectorTabAtom } from '@/atoms/tab-browser'

export type MessagingPlatform = 'telegram' | 'whatsapp' | 'lark' | 'wechat' | 'wecom'

export interface UseMessagingConnectOptions {
  /** Session to bind the pairing code to. */
  sessionId: string
  /**
   * Called when the user clicks Telegram or Lark but the platform isn't
   * connected yet. Default: navigate to messaging settings + toast.
   * Playground overrides this to toast only (it has no router).
   */
  onTelegramNotConfigured?: () => void
  /**
   * Override the error classifier used when pairing-code generation fails.
   * Default: {@link classifyMessagingError} — matches "not connected" and
   * "rate limit" messages into i18n keys.
   */
  classifyError?: (err: unknown, t: TFunction) => string
}

/**
 * Shared connect-and-pair handler used by both the dropdown/context-menu
 * `MessagingSessionMenuItem` and the drawer-based `CompactSessionMenu`.
 */
export function useMessagingConnect({
  sessionId,
  onTelegramNotConfigured,
  classifyError = classifyMessagingError,
}: UseMessagingConnectOptions) {
  const { t } = useTranslation()
  const setMessagingDialog = useSetAtom(messagingDialogAtom)
  const openConnectorTab = useSetAtom(openConnectorTabAtom)

  return React.useCallback(async (platform: MessagingPlatform) => {
    // First-run check — avoid hitting the server if the platform is not
    // connected. Failure to read config is treated as "unknown" and falls
    // through to attempting pairing so the server surfaces a real error.
    try {
      const cfg = await window.electronAPI.getMessagingConfig()
      const runtime = cfg?.runtime?.[platform as keyof typeof cfg.runtime]
      const isConnected = Boolean(runtime?.connected)
      if (!isConnected) {
        if (platform === 'whatsapp') {
          setMessagingDialog({ kind: 'wa_connect', continueToPairingSessionId: sessionId })
        } else if (platform === 'lark' || platform === 'wechat' || platform === 'wecom') {
          // POO-512 U3: Feishu/WeChat live on the CONNECTOR market now — one
          // toast with a「去连接」action that opens the connector tab focused
          // on that platform's card (PAGE-06: 提示带「去连接」，点了停在对应卡).
          const name = platform === 'lark'
            ? t('connector.bundle.feishu.name')
            : platform === 'wecom'
              ? t('connector.bundle.wecom.name')
              : t('connector.bundle.wechat.name')
          const notConnectedKey = platform === 'wecom'
            ? t('sessionMenu.weComNotConnected')
            : t('toast.connectorNotConnected', { name })
          toast.info(notConnectedKey, {
            action: {
              label: t('connector.toast.goConnect'),
              // The messaging platform id 'lark' is the connector id 'feishu'.
              onClick: () => openConnectorTab({ focusConnectorId: platform === 'lark' ? 'feishu' : platform }),
            },
          })
        } else if (onTelegramNotConfigured) {
          onTelegramNotConfigured()
        } else {
          // Telegram: the only platform that still pairs through a Settings
          // dialog rather than an inline/connector flow.
          navigate(routes.view.settings('messaging'))
          toast.info(t('toast.telegramNotConfiguredOpenSettings'))
        }
        return
      }
    } catch {
      // Fall through to attempting pairing code generation.
    }

    // POO-516 V8: lark/wechat/wecom connected → PIN the session (钉住=以后
    // 这个聊天软件发的消息都进这个会话). The pairing dialog remains only
    // for telegram/whatsapp. The pin RPC carries sessionId+platform; the
    // main-side handler resolves channelId from the connector row's owner.
    if (platform === 'lark' || platform === 'wechat' || platform === 'wecom') {
      try {
        await window.electronAPI.pinConnectorChannel(sessionId, platform)
        toast.success(t('sessionMenu.pinDone'))
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (/CONNECTOR_NOT_CONNECTED/i.test(msg)) {
          const name = platform === 'lark'
            ? t('connector.bundle.feishu.name')
            : platform === 'wecom'
              ? t('connector.bundle.wecom.name')
              : t('connector.bundle.wechat.name')
          const notConnectedKey = platform === 'wecom'
            ? t('sessionMenu.weComNotConnected')
            : t('toast.connectorNotConnected', { name })
          toast.info(notConnectedKey, {
            action: {
              label: t('connector.toast.goConnect'),
              onClick: () => openConnectorTab({ focusConnectorId: platform === 'lark' ? 'feishu' : platform }),
            },
          })
        } else {
          toast.error(t('sessionMenu.pinFailed'))
        }
      }
      return
    }

    setMessagingDialog({
      kind: 'pairing',
      platform,
      sessionId,
      code: null,
      expiresAt: null,
    })
    try {
      const result = await window.electronAPI.generateMessagingPairingCode(sessionId, platform)
      setMessagingDialog({
        kind: 'pairing',
        platform,
        sessionId,
        code: result.code,
        expiresAt: result.expiresAt,
        botUsername: result.botUsername,
      })
    } catch (err) {
      setMessagingDialog({
        kind: 'pairing',
        platform,
        sessionId,
        code: null,
        expiresAt: null,
        error: classifyError(err, t),
      })
    }
  }, [sessionId, onTelegramNotConfigured, classifyError, setMessagingDialog, openConnectorTab, t])
}

export interface MessagingSessionMenuItemProps extends UseMessagingConnectOptions {}

export function MessagingSessionMenuItem(props: MessagingSessionMenuItemProps) {
  const { t } = useTranslation()
  const { MenuItem, Sub, SubTrigger, SubContent } = useMenuComponents()
  const handleConnectMessaging = useMessagingConnect(props)

  return (
    <Sub>
      <SubTrigger className="pr-2">
        <MessageSquare className="h-3.5 w-3.5" />
        <span className="flex-1">{t('sessionMenu.connectMessaging')}</span>
      </SubTrigger>
      <SubContent>
        <MenuItem onClick={() => handleConnectMessaging('telegram')}>
          <span>Telegram</span>
        </MenuItem>
        <MenuItem onClick={() => handleConnectMessaging('whatsapp')}>
          <span>WhatsApp</span>
        </MenuItem>
        {/* POO-512 U3: Feishu rides the connector market — the item says
            where the conversation continues, not which dialog opens. */}
        <MenuItem onClick={() => handleConnectMessaging('lark')}>
          <span>{t('sessionMenu.continueInFeishu')}</span>
        </MenuItem>
        {/* POO-486: WeChat rides the connector market's ClawBot pairing —
            pairing codes were already supported backend-side (registry +
            /pair from WeChat); only this menu entry was missing. */}
        <MenuItem onClick={() => handleConnectMessaging('wechat')}>
          <span>WeChat / 微信</span>
        </MenuItem>
        {/* POO-516 V8: WeCom rides the connector market (the robot's long
            connection); the item says where the conversation continues. */}
        <MenuItem onClick={() => handleConnectMessaging('wecom')}>
          <span>{t('sessionMenu.continueInWeCom')}</span>
        </MenuItem>
      </SubContent>
    </Sub>
  )
}

/**
 * Translate raw errors from the pairing-code RPC into user-facing text.
 * Narrow on purpose — only classifies well-known failure modes into
 * localized copy; anything unknown degrades to a generic retry suggestion
 * (the raw diagnostic stays in the console) so technical English text never
 * reaches the dialog.
 */
export function classifyMessagingError(err: unknown, t: TFunction): string {
  const msg = err instanceof Error ? err.message : String(err)
  if (/platform not connected|no adapter|not configured/i.test(msg)) {
    return t('toast.messagingNotConfigured')
  }
  if (/rate.?limit/i.test(msg)) {
    return t('toast.messagingRateLimited')
  }
  console.error('[MessagingSessionMenuItem] pairing code failed:', err)
  return t('dialog.pairingCode.error.generic')
}
