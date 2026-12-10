/**
 * POO-304 (P3 review dead-code cleanup): the TWO OS actions shared by every
 * face whose bytes are already on disk but whose in-app render stops — the
 * cannot-render face, the 100 MB too-large faces (tab / office / overlay) —
 * previously implemented three times over. The buttons ride the platform
 * actions (App wires them to the external open / reveal bridges);
 * `testIdPrefix` keeps each face's own assertion hooks.
 */

import { useTranslation } from 'react-i18next'
import { ExternalLink, FolderOpen } from 'lucide-react'
import { usePlatform } from '@polo-ai/ui'
import { getFileManagerName } from '@/lib/platform'

export function FileOsActionButtons({ path, testIdPrefix }: { path: string; testIdPrefix: string }) {
  const { t } = useTranslation()
  const platform = usePlatform()
  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        data-testid={`${testIdPrefix}-open-default-app`}
        onClick={() => platform.onOpenFileExternal?.(path)}
        className="flex h-7 items-center gap-1.5 rounded-[6px] border px-2.5 text-[12px] hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <ExternalLink className="size-3.5" aria-hidden="true" />
        {t('browserArea.file.openWithDefaultApp')}
      </button>
      <button
        type="button"
        data-testid={`${testIdPrefix}-reveal`}
        onClick={() => platform.onRevealInFinder?.(path)}
        className="flex h-7 items-center gap-1.5 rounded-[6px] border px-2.5 text-[12px] hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <FolderOpen className="size-3.5" aria-hidden="true" />
        {t('browserArea.file.revealInFolder', { fileManager: getFileManagerName() })}
      </button>
    </div>
  )
}
