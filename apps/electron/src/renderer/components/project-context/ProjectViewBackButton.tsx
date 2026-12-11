import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowLeft } from 'lucide-react'
import { PanelHeaderCenterButton } from '@/components/ui/PanelHeaderCenterButton'

/**
 * POO-327: the「返回对话」arrow that leads the panel header's start cluster
 * while a project content view (文件 / 事实) is open on desktop. Pure icon
 * button — same header sizing as every other PanelHeaderCenterButton — with
 * tooltip + accessible name from `projectContext.backToChat`; clicking lands
 * on `setProjectTab('messages')` (the same state Esc reaches). Invisible in
 * compact mode (the tab strip's「消息」is the return) and outside project
 * panes; the callers own that gating.
 */
type ProjectViewBackButtonProps = Omit<
  React.ComponentProps<typeof PanelHeaderCenterButton>,
  'icon' | 'tooltip' | 'aria-label' | 'data-testid'
>

export function ProjectViewBackButton(props: ProjectViewBackButtonProps) {
  const { t } = useTranslation()
  const label = t('projectContext.backToChat')
  return (
    <PanelHeaderCenterButton
      icon={<ArrowLeft className="h-4 w-4" />}
      tooltip={label}
      aria-label={label}
      data-testid="pc-back-to-chat"
      {...props}
    />
  )
}
