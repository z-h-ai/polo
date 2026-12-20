/**
 * ConversationSettingsPage (POO-391) — 「对话」.
 *
 * U0 placeholder: page header + empty container only. Loaded lazily via
 * React.lazy from settings-pages.ts (never through the settings index barrel)
 * so the code stays out of the renderer's first-screen closure. U3 replaces
 * this file with the input + capabilities sections.
 */

import { useTranslation } from 'react-i18next'
import { PanelHeader } from '@/components/app-shell/PanelHeader'
import type { DetailsPageMeta } from '@/lib/navigation-registry'

export const meta: DetailsPageMeta = {
  navigator: 'settings',
  slug: 'conversation',
}

export default function ConversationSettingsPage() {
  const { t } = useTranslation()

  return (
    <div className="flex h-full flex-col">
      <PanelHeader title={t('settings.conversation.title')} />
      <div className="min-h-0 flex-1" />
    </div>
  )
}
