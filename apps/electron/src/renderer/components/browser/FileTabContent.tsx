/**
 * POO-265 U4a — the file tab's content SHELL (Spec D2 file row / D9). The
 * built-in viewer mounts into the `children` slot and the 「⋯」 menu actions
 * into `menuItems` (both U8); until then the shell renders an empty viewer
 * area and a disabled menu anchor. Local files load via `polo-file:` in U8 —
 * this shell never loads content itself.
 */

import { useTranslation } from 'react-i18next'
import { MoreHorizontal } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { BrowserAreaTabInfo } from '../../../shared/types'

export type FileTabContentHost = 'sidebar' | 'popout'

export interface FileTabContentProps {
  tab: BrowserAreaTabInfo
  /** Which host renders the content — the sidebar pane or the U6 standalone window. */
  host?: FileTabContentHost
  /** Spec D8: grayed while the assistant operates (file tabs are never agent-driven, kept for symmetry). */
  agentControlActive?: boolean
  /** U8: the built-in viewer (embedded mode, code read-only). */
  children?: React.ReactNode
  /** U8: the 「⋯」 menu (default app open / reveal / view source). */
  menuItems?: React.ReactNode
}

export function FileTabContent({
  tab,
  host = 'sidebar',
  agentControlActive = false,
  children,
  menuItems,
}: FileTabContentProps) {
  const { t } = useTranslation()
  return (
    <div
      data-testid="browser-area-content-file"
      data-host={host}
      data-file-tab-id={tab.id}
      aria-disabled={agentControlActive || undefined}
      className={cn(
        'relative flex flex-1 flex-col bg-background',
        agentControlActive && 'pointer-events-none opacity-70',
      )}
    >
      <div className="absolute right-2 top-2 z-[1]">
        {menuItems ?? (
          <button
            type="button"
            aria-label={t('browserArea.file.menu')}
            disabled
            data-testid="browser-area-file-menu-anchor"
            className="flex h-6 w-6 items-center justify-center rounded-[4px] text-muted-foreground/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-40"
          >
            <MoreHorizontal className="size-4" aria-hidden="true" />
          </button>
        )}
      </div>
      <div className="flex-1 overflow-hidden" data-testid="browser-area-file-viewer">
        {children}
      </div>
    </div>
  )
}
