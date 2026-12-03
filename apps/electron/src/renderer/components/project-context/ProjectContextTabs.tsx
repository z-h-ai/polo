import { useTranslation } from 'react-i18next'
import * as Icons from 'lucide-react'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { PanelHeaderCenterButton } from '@/components/ui/PanelHeaderCenterButton'
import { cn } from '@/lib/utils'

/**
 * The project-session tab strip (POO-196, Spec v2): 消息 / 文件 / Pin,
 * rendered between the PanelHeader and the chat display ONLY when the session
 * belongs to the committed enterprise project space. The strip is a Radix
 * Tabs root used purely as the selector — the messages pane (ChatDisplay)
 * stays mounted underneath, so tab switches never unmount the conversation.
 *
 * POO-196 R3 (adjudication D11): the members entry no longer rides this row
 * — it moved to the PanelHeader actions (「成员 N」, testid pc-members-button
 * retained), and the assertion is that the strip stays a pure three-tab
 * selector with no members affordance in the tablist.
 */

export type ProjectContextTab = 'messages' | 'files' | 'pins'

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
            <Icons.MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
            {t('projectContext.tabs.messages')}
          </TabsTrigger>
          <TabsTrigger
            value="files"
            className="gap-1.5 rounded-b-none border-b-2 border-transparent px-3 py-1.5 text-[13px] font-medium shadow-none data-[state=active]:rounded-none data-[state=active]:border-accent data-[state=active]:bg-transparent data-[state=active]:text-foreground data-[state=active]:shadow-none"
            data-testid="pc-tab-files"
          >
            <Icons.FolderClosed className="h-3.5 w-3.5" aria-hidden="true" />
            {t('projectContext.tabs.files')}
          </TabsTrigger>
          <TabsTrigger
            value="pins"
            className="gap-1.5 rounded-b-none border-b-2 border-transparent px-3 py-1.5 text-[13px] font-medium shadow-none data-[state=active]:rounded-none data-[state=active]:border-accent data-[state=active]:bg-transparent data-[state=active]:text-foreground data-[state=active]:shadow-none"
            data-testid="pc-tab-pins"
          >
            <Icons.Pin className="h-3.5 w-3.5" aria-hidden="true" />
            {t('projectContext.tabs.pins')}
          </TabsTrigger>
        </TabsList>
      </Tabs>
    </div>
  )
}

/**
 * POO-221 D2: desktop replacement for the tab strip — 文件 / 置顶 as header
 * icon buttons. Click switches the content view; clicking the active one (or
 * Esc, see view.projectContextBack) returns to messages, the default view.
 * Reuses projectContext.tabs.* copy; testids pc-tab-files / pc-tab-pins carry over.
 */
export function ProjectContextViewButtons({ value, onValueChange, className }: ProjectContextTabsProps) {
  const { t } = useTranslation()
  const items: Array<{ tab: ProjectContextTab; testId: string; label: string; Icon: Icons.LucideIcon }> = [
    { tab: 'files', testId: 'pc-tab-files', label: t('projectContext.tabs.files'), Icon: Icons.FolderClosed },
    { tab: 'pins', testId: 'pc-tab-pins', label: t('projectContext.tabs.pins'), Icon: Icons.Pin },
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
