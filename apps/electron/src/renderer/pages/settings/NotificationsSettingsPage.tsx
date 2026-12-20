/**
 * NotificationsSettingsPage (POO-391 U2) — 「通知」.
 *
 * Two switches: desktop notifications (the master switch, mirrored into
 * notificationsEnabledAtom so the chat surfaces stop/start notifying
 * immediately) and the notification sound. Writes go through the existing
 * notification config channels; the main process re-reads both switches at
 * send time, so a change applies to the very next notification — no restart.
 * Turning desktop notifications back on fires a confirmation notification in
 * the UI language (composed here, never in the main process).
 *
 * On a device without system-notification support both switches are disabled
 * and the unsupported notice explains why.
 *
 * Loaded lazily via React.lazy from settings-pages.ts (never through the
 * settings index barrel) so the code stays out of the renderer's first-screen
 * closure.
 */

import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSetAtom } from 'jotai'
import { CircleAlert } from 'lucide-react'
import { toast } from 'sonner'
import { PanelHeader } from '@/components/app-shell/PanelHeader'
import { ScrollArea } from '@/components/ui/scroll-area'
import type { DetailsPageMeta } from '@/lib/navigation-registry'
import { notificationsEnabledAtom } from '@/atoms/app-settings'
import {
  SettingsSection,
  SettingsCard,
  SettingsToggle,
} from '@/components/settings'

export const meta: DetailsPageMeta = {
  navigator: 'settings',
  slug: 'notifications',
}

// Same notice styling as the diagnostics page's unsupported hint — not a new
// visual, just the existing pattern.
const NOTICE_CLASS = 'flex items-start gap-2 px-3 py-2 rounded-lg border border-info/20 bg-info/10 text-xs text-info-text'

export default function NotificationsSettingsPage() {
  const { t } = useTranslation()
  const setNotificationsEnabledInStore = useSetAtom(notificationsEnabledAtom)
  // Null until the stored state arrives; the switches then read what is
  // actually configured. `supported === false` grays everything out.
  const [desktopEnabled, setDesktopEnabled] = useState<boolean | null>(null)
  const [soundEnabled, setSoundEnabled] = useState<boolean | null>(null)
  const [supported, setSupported] = useState<boolean | null>(null)

  useEffect(() => {
    window.electronAPI.getNotificationSupport().then(setSupported).catch(() => setSupported(false))
    window.electronAPI.getNotificationsEnabled().then(setDesktopEnabled).catch(() => {})
    window.electronAPI.getNotificationSoundEnabled().then(setSoundEnabled).catch(() => {})
  }, [])

  // Generic save-failure copy reused from the existing locale keys (POO-391
  // adds no keys): the settings-surface "save failed; reverted" wording.
  const saveFailedText = t('settings.permissions.mode.saveFailed')

  // Optimistic flip, reverted when the write fails: the switch never shows a
  // state that is not (or was not) persisted.
  const changeDesktopEnabled = useCallback(async (enabled: boolean) => {
    const previous = desktopEnabled
    setDesktopEnabled(enabled)
    try {
      await window.electronAPI.setNotificationsEnabled(enabled)
      // Mirror into the window-level atom so notification gating in the chat
      // surfaces follows immediately.
      setNotificationsEnabledInStore(enabled)
      // On-from-off confirmation — sent only after the write landed, so the
      // master switch in the main process lets it through. Copy is composed
      // here in the UI language.
      if (enabled) {
        void window.electronAPI.showNotification(
          t('settings.notifications.confirmTitle'),
          t('settings.notifications.confirmBody'),
          '',
          '',
        )
      }
    } catch {
      setDesktopEnabled(previous)
      toast.error(saveFailedText)
    }
  }, [desktopEnabled, setNotificationsEnabledInStore, t, saveFailedText])

  const changeSoundEnabled = useCallback(async (enabled: boolean) => {
    const previous = soundEnabled
    setSoundEnabled(enabled)
    try {
      await window.electronAPI.setNotificationSoundEnabled(enabled)
    } catch {
      setSoundEnabled(previous)
      toast.error(saveFailedText)
    }
  }, [soundEnabled, saveFailedText])

  const unsupported = supported === false

  return (
    <div className="flex flex-col h-full">
      <PanelHeader title={t('settings.notifications.title')} />
      <ScrollArea className="flex-1">
        <div className="px-5 py-7 max-w-3xl mx-auto space-y-5">
          {unsupported ? (
            <div className={NOTICE_CLASS} role="status" data-testid="notifications-unsupported">
              <CircleAlert className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span>{t('settings.notifications.unsupported')}</span>
            </div>
          ) : null}

          <SettingsSection title={t('settings.notifications.title')}>
            <SettingsCard>
              <div data-testid="notifications-desktop-toggle">
                <SettingsToggle
                  label={t('settings.notifications.desktopNotifications')}
                  description={t('settings.notifications.desktopNotificationsDesc')}
                  checked={desktopEnabled ?? true}
                  disabled={unsupported || desktopEnabled === null}
                  onCheckedChange={(checked) => { void changeDesktopEnabled(checked) }}
                />
              </div>
              <div data-testid="notifications-sound-toggle">
                <SettingsToggle
                  label={t('settings.notifications.sound')}
                  description={t('settings.notifications.soundDesc')}
                  checked={soundEnabled ?? true}
                  disabled={unsupported || soundEnabled === null}
                  onCheckedChange={(checked) => { void changeSoundEnabled(checked) }}
                />
              </div>
            </SettingsCard>
          </SettingsSection>
        </div>
      </ScrollArea>
    </div>
  )
}
