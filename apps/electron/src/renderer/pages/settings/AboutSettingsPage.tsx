/**
 * AboutSettingsPage (POO-391) — 「关于与帮助」.
 *
 * U0 placeholder: page header + empty container only. Loaded lazily via
 * React.lazy from settings-pages.ts (never through the settings index barrel)
 * so the code stays out of the renderer's first-screen closure. U6 replaces
 * this file with version/updates, privacy, help and the diagnostics sections
 * (old `settings/diagnostics` deep links resolve here — see
 * resolveRenderableSettingsSubpage in shared/menu-schema.ts).
 */

import { useTranslation } from 'react-i18next'
import { PanelHeader } from '@/components/app-shell/PanelHeader'
import type { DetailsPageMeta } from '@/lib/navigation-registry'

export const meta: DetailsPageMeta = {
  navigator: 'settings',
  slug: 'about',
}

export default function AboutSettingsPage() {
  const { t } = useTranslation()

  return (
    <div className="flex h-full flex-col">
      <PanelHeader title={t('settings.about.title')} />
      <div className="min-h-0 flex-1" />
    </div>
  )
}
