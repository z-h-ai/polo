/**
 * PermissionGrantsSettingsPage (POO-425)
 *
 * Polo-scope settings page showing the「以后都不再问」remembered grants, so
 * users who cannot reach the assistant-scope permissions page (e.g. enterprise
 * committed spaces, where the account menu is the only settings entry) can
 * still revoke persisted grants. The body reuses the existing
 * RememberedGrantsSection — same list, same delete, same refresh.
 */

import { useTranslation } from 'react-i18next'
import { PanelHeader } from '@/components/app-shell/PanelHeader'
import { ScrollArea } from '@/components/ui/scroll-area'
import { HeaderMenu } from '@/components/ui/HeaderMenu'
import { routes } from '@/lib/navigate'
import type { DetailsPageMeta } from '@/lib/navigation-registry'
import PermissionModeDefaultsSection from './PermissionModeDefaultsSection'
import RememberedGrantsSection from './RememberedGrantsSection'

export const meta: DetailsPageMeta = {
  navigator: 'settings',
  slug: 'permission-grants',
}

export default function PermissionGrantsSettingsPage() {
  const { t } = useTranslation()

  return (
    <div className="h-full flex flex-col">
      <PanelHeader title={t("settings.permissionGrants.title")} actions={<HeaderMenu route={routes.view.settings('permission-grants')} />} />
      <div className="flex-1 min-h-0 mask-fade-y">
        <ScrollArea className="h-full">
          <div className="px-5 py-7 max-w-3xl mx-auto">
            <div className="space-y-8">
              {/* POO-391 U7: the「AI 能自己做什么」defaults section sits above
                  the remembered grants (spec §3.6 order). Hidden by itself when
                  there is no active workspace. */}
              <PermissionModeDefaultsSection />
              {/* POO-425: the shared「已记住的授权」section (list + per-row
                  revoke) — single implementation, no duplicate here. */}
              <RememberedGrantsSection />
            </div>
          </div>
        </ScrollArea>
      </div>
    </div>
  )
}
