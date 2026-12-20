import { useTranslation } from 'react-i18next'
import { FolderClosed, MessageSquare } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { PanelHeaderCenterButton } from '@/components/ui/PanelHeaderCenterButton'
import { cn } from '@/lib/utils'

/**
 * The project-session tab strip (POO-196 → POO-328): 消息 / 文件, rendered
 * between the PanelHeader and the chat display ONLY when the session belongs
 * to the committed enterprise project space. The strip is a Radix Tabs root
 * used purely as the selector — the messages pane (ChatDisplay) stays mounted
 * underneath, so tab switches never unmount the conversation.
 *
 * POO-328 D1: the FACTS entry is gone — the fact entries live inside the
 * files page (the merged library), so the header keeps a single 文件 icon and
 * the compact strip narrows to 消息 / 文件.
 */

export type ProjectContextTab = 'messages' | 'files'

export interface ProjectContextTabsProps {
  value: ProjectContextTab
  onValueChange: (tab: ProjectContextTab) => void
  className?: string
}

export function ProjectContextTabs({ value, onValueChange, className }: ProjectContextTabsProps) {
  const { t } = useTranslation()

  return (
    <div className={cn('flex shrink-0 items-center border-b border-border/50 px-3', className)}>
      <Tabs
        value={value}
        onValueChange={(next) => onValueChange(next as ProjectContextTab)}
        className="min-w-0 flex-1"
        data-testid="pc-tabs"
      >
        <TabsList
          className="h-8 justify-start gap-1 rounded-none border-none bg-transparent p-0 text-muted-foreground"
          aria-label={t('projectContext.tabs.aria')}
        >
          <TabsTrigger
            value="messages"
            className="gap-1.5 rounded-b-none border-b-2 border-transparent px-3 py-1.5 text-[13px] font-medium shadow-none data-[state=active]:rounded-none data-[state=active]:border-accent data-[state=active]:bg-transparent data-[state=active]:text-foreground data-[state=active]:shadow-none"
            data-testid="pc-tab-messages"
          >
            <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
            {t('projectContext.tabs.messages')}
          </TabsTrigger>
          <TabsTrigger
            value="files"
            className="gap-1.5 rounded-b-none border-b-2 border-transparent px-3 py-1.5 text-[13px] font-medium shadow-none data-[state=active]:rounded-none data-[state=active]:border-accent data-[state=active]:bg-transparent data-[state=active]:text-foreground data-[state=active]:shadow-none"
            data-testid="pc-tab-files"
          >
            <FolderClosed className="h-3.5 w-3.5" aria-hidden="true" />
            {t('projectContext.tabs.files')}
          </TabsTrigger>
        </TabsList>
      </Tabs>
    </div>
  )
}

/**
 * POO-221 D2 (POO-328 revision): desktop replacement for the tab strip — the
 * 文件 header icon button. Click switches to the files view; clicking it
 * again (or Esc, see view.projectContextBack) returns to messages, the
 * default view. Reuses projectContext.tabs.* copy; testid pc-tab-files
 * carries over. POO-328 D1: only ONE icon — the fact entries live in the
 * files page (the merged library), so the facts button is gone.
 */
export function ProjectContextViewButtons({ value, onValueChange, className }: ProjectContextTabsProps) {
  const { t } = useTranslation()
  const items: Array<{ tab: ProjectContextTab; testId: string; label: string; Icon: LucideIcon }> = [
    { tab: 'files', testId: 'pc-tab-files', label: t('projectContext.tabs.files'), Icon: FolderClosed },
  ]
  return (
    <div className={cn('flex items-center gap-1.5', className)} data-testid="pc-view-buttons" role="group" aria-label={t('projectContext.tabs.aria')}>
      {items.map(({ tab, testId, label, Icon }) => {
        const active = value === tab
        return (
          <PanelHeaderCenterButton
            key={tab}
            icon={<Icon className="h-4 w-4" />}
            tooltip={label}
            aria-label={label}
            aria-pressed={active}
            data-testid={testId}
            onClick={() => onValueChange(active ? 'messages' : tab)}
            className={active ? 'bg-accent/10 text-accent shadow-tinted hover:bg-accent/15 hover:text-accent hover:shadow-tinted' : undefined}
          />
        )
      })}
    </div>
  )
}
