import { useTranslation } from 'react-i18next'
import { TriangleAlert } from 'lucide-react'
import type { PcEntrySourceNotice } from '@polo-ai/shared/protocol'
import { Tooltip, TooltipTrigger, TooltipContent } from '@polo-ai/ui'
import { cn } from '@/lib/utils'

/**
 * POO-261 D13/D7: the warning icon BEFORE an entry's title wherever the entry
 * shows (list row and detail alike, Spec 规则 05). `sourceNotice` is derived
 * at READ time server-side — an asset source whose file moved to a newer
 * version answers 「来源已更新到新版本」, a vanished/archived source answers
 * 「来源已删除」; the reason rides the hover tooltip, never a banner (视觉
 * 定案: 标题前一个警告图标，悬停说明原因).
 */

export function SourceNoticeIcon({ notice, className }: { notice: PcEntrySourceNotice; className?: string }) {
  const { t } = useTranslation()
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          className={cn('inline-flex shrink-0 cursor-default items-center', className)}
          data-testid="pc-source-notice-icon"
          data-notice={notice}
        >
          <TriangleAlert className="h-3.5 w-3.5 text-amber-500" aria-hidden="true" />
        </span>
      </TooltipTrigger>
      <TooltipContent>
        {t(notice === 'updated' ? 'projectContext.sourceNotice.updated' : 'projectContext.sourceNotice.deleted')}
      </TooltipContent>
    </Tooltip>
  )
}
