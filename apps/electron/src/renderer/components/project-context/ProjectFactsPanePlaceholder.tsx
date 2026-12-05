import * as React from 'react'
import { useTranslation } from 'react-i18next'
import * as Icons from 'lucide-react'

/**
 * POO-261 C3 placeholder for the facts view (the third project tab). C4
 * replaces this file's usage with the real ProjectFactsPane
 * (D13: 列表 + 详情 + 编辑器). Until then the tab must not render any pin
 * remnant — a neutral empty face is the smallest honest placeholder.
 *
 * DELETED WITH C4: once ProjectFactsPane lands, this component (and its two
 * mounts in ChatPage / ProjectConversationEmptyState) go away.
 */
export function ProjectFactsPanePlaceholder() {
  const { t } = useTranslation()
  return (
    <div
      className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 rounded-[16px] border border-dashed border-border px-5 py-10 text-center"
      data-testid="pc-facts-placeholder"
    >
      <Icons.BookmarkCheck className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
      <p className="text-[13px] text-foreground">{t('projectContext.facts.emptyTitle')}</p>
      <p className="text-[12px] text-muted-foreground">{t('projectContext.facts.emptyHint')}</p>
    </div>
  )
}
