/**
 * NotificationsSettingsPage (POO-391) — 「通知」.
 *
 * U0 placeholder: page header + empty container only. Loaded lazily via
 * React.lazy from settings-pages.ts (never through the settings index barrel)
 * so the code stays out of the renderer's first-screen closure. U2 replaces
 * this file with the desktop-notification and sound toggles.
 */

import { useTranslation } from 'react-i18next'
import { PanelHeader } from '@/components/app-shell/PanelHeader'
import type { DetailsPageMeta } from '@/lib/navigation-registry'

export const meta: DetailsPageMeta = {
  navigator: 'settings',
  slug: 'notifications',
}

export default function NotificationsSettingsPage() {
  const { t } = useTranslation()

  return (
    <div className="flex h-full flex-col">
      <PanelHeader title={t('settings.notifications.title')} />
      <div className="min-h-0 flex-1" />
    </div>
  )
}
