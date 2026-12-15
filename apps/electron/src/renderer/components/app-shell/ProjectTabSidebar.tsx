import { useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Settings2 } from 'lucide-react'

import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  clientWorkbenchDialogClassName,
  clientWorkbenchOverlayClassName,
  useClientWorkbenchStyle,
} from '@/components/ui/client-workbench'
import { useCollaborationRoster } from '@/components/project-context/useCollaborationRoster'
import { ProjectSettingsView } from '@/components/projects/ProjectSettingsView'
import type { ProjectFileEditPolicy } from '@polo-ai/shared/protocol'
import type { WireProjectSummary } from '@/components/projects/projects-api'
import type { ActiveProjectRef } from '@/components/projects/projects-bus'
import { isSeparatorItem, type SidebarItem } from './LeftSidebar'
import { useOptionalAppShellContext } from '@/context/AppShellContext'
import { ProjectTabHomeButton } from './project-corner-home'

/**
 * POO-205 C8 (R7), trimmed by POO-208: the ENTERPRISE PROJECT tab's sidebar
 * identity block and its settings dialog.
 *
 * The project tab's left column is the PROJECT, not the workspace: the
 * workspace-global entries (sources / skills / automations / settings) are
 * workspace data (Q13/J-5) and their create flows need a workspace session,
 * which an enterprise project tab can never provide. What stays is the
 * conversation filter list (AppShell keeps `nav:allSessions` + `nav:labels`,
 * already filtered to the active project) under this header:
 *
 * - identity: project name + one-line purpose;
 * - settings: the gear opening the project settings dialog (the ONLY entry
 *   now that the home card lost its button, R8);
 * - conversations: the filter list AppShell keeps (`nav:allSessions` +
 *   `nav:labels`), already filtered to the active project.
 *
 * POO-208: the members row is GONE — the sidebar entry duplicated the
 * header's「成员 N」button and taught two homes for the same surface; the
 * chat header is now the single members entry. The roster hook STAYS: the
 * settings dialog reads the member count and the viewer's role from it.
 *
 * POO-207: no 「新建会话」 here — the navigator (session list) header has
 * owned new-session since POO-202, and the duplicate button only taught two
 * homes for the same action.
 *
 * The identity reads the projects-bus `ActiveProjectRef`, so a settings save
 * that refreshes the active tab's project payload re-publishes through the
 * tab bridge and this header re-renders with the fresh name/purpose.
 */

/** The conversation-filter rows + project-scoped entries an enterprise project
 * tab keeps. Everything else in the unified sidebar is workspace-global and
 * must not appear. POO-253 v2 adds `nav:projectSkillReviews` — the amber
 * 「待审核 (N)」row, inserted after nav:projectSkills ONLY while the viewer
 * has reviewable pending proposals. */
export const PROJECT_TAB_SIDEBAR_IDS = new Set(['nav:allSessions', 'nav:labels', 'nav:projectSkills', 'nav:projectSkillReviews', 'nav:projectPrompts'])
const PROJECT_TAB_SIDEBAR_SEPARATOR_IDS = new Set(['separator:project-skills'])

/** C8 R7 gate, opened by POO-269 D13 (PSP-04): the project layout exists for
 * a committed space — ENTERPRISE or PERSONAL — whose ACTIVE tab hosts a
 * project; the personal project tab is the enterprise one minus the member
 * surfaces (gated at the roster/review consumers). `null` (un-hydrated /
 * local-account window) and every non-project tab still fail every branch:
 * the unified sidebar passes through untouched. Kept pure so the反例 stays
 * testable without an AppShell mount. */
export function isProjectTabLayout(
  spaceKind: 'personal' | 'enterprise' | null,
  activeTab: { type: string } | null | undefined,
): boolean {
  return (spaceKind === 'enterprise' || spaceKind === 'personal') && activeTab?.type === 'project'
}

/** C8 R7 sidebar trim — the whitelist form, so a future workspace-global row
 * can never leak into a project tab by omission. Non-enterprise callers pass
 * the array through untouched (the personal sidebar is unchanged).
 *
 * POO-253 v2: `options.reviewsItem` — the「待审核 (N)」sidebar row — is
 * INSERTED immediately after nav:projectSkills when provided (AppShell builds
 * it only while `pendingReviewCount > 0`); absent means the row never renders. */
export function projectTabSidebarItems(items: SidebarItem[], options?: { reviewsItem?: SidebarItem }): SidebarItem[] {
  const kept: SidebarItem[] = []
  for (const item of items) {
    if (isSeparatorItem(item)) {
      if (PROJECT_TAB_SIDEBAR_SEPARATOR_IDS.has(item.id)) kept.push(item)
      continue
    }
    if (PROJECT_TAB_SIDEBAR_IDS.has(item.id)) {
      kept.push(item)
      if (item.id === 'nav:projectSkills' && options?.reviewsItem) {
        kept.push(options.reviewsItem)
      }
    }
  }
  return kept
}

/** The live role for authority decisions — the MEMBER PANEL's source first
 * (the roster row of the acting account), the tab-carried snapshot only as
 * the fill-in before the list has spoken. */
export function projectTabViewerRole(project: ActiveProjectRef, rosterViewerRole: ActiveProjectRef['myRole'] | null): ActiveProjectRef['myRole'] | null {
  return rosterViewerRole ?? project.myRole
}

export interface ProjectTabSidebarProps {
  /** The ACTIVE tab's project (the projects-bus ref — scope-stamped). */
  project: ActiveProjectRef
  /** A settings save landed: the caller refreshes the active tab's project
   * payload (which re-publishes the bus and re-renders this header). */
  onProjectSaved?: (fresh: { name: string; purpose?: string; instructions?: string; fileEditPolicy?: ProjectFileEditPolicy | null; myRole: ActiveProjectRef['myRole'] }) => void
  /**
   * POO-249 PROJ-UI-01: true when this sidebar is the frameless desktop
   * project tab's LEFTMOST visible column — it then clears the macOS traffic
   * lights (36px = pt-9 below the lights at y≈17..29) and its header acts as
   * a window drag region. AppShell passes it so strictly one column pads.
   */
  compensateForStoplight?: boolean
}

export function ProjectTabSidebar({ project, onProjectSaved, compensateForStoplight }: ProjectTabSidebarProps) {
  const { t } = useTranslation()
  const workbenchStyle = useClientWorkbenchStyle()
  // POO-301: when this sidebar is the project tab's LEFTMOST visible column
  // (host = 'sidebar'), its header carries the single corner 返回首页 button.
  // Optional reader on purpose: hosts without an AppShellProvider (isolated
  // tests, embedded surfaces) simply render no corner button.
  const appShellContext = useOptionalAppShellContext()
  const projectCornerHomeHost = appShellContext?.projectCornerHomeHost
  const showCornerHome = projectCornerHomeHost === 'sidebar'

  const [settingsOpen, setSettingsOpen] = useState(false)

  // POO-269 D13: the member roster is ENTERPRISE-only — a personal project
  // (no organizationEnterpriseId) passes `null`, so the wire is never pulled;
  // `viewerRole` falls back to the tab-carried `myRole` ('owner' by contract)
  // and the member count degrades to the literal 1.
  // POO-383 review F6: the roster scope carries the active workspace id so the
  // shared members store keys on the capabilities form
  // acct::workspace::space::project (absent in provider-less hosts → '' bucket).
  const membersScope = useMemo(() => (
    project.organizationEnterpriseId === undefined
      ? null
      : {
        accountId: project.accountId,
        workspaceId: appShellContext?.activeWorkspaceId ?? undefined,
        productSpaceId: project.organizationProductSpaceId,
        organizationEnterpriseId: project.organizationEnterpriseId,
        projectId: project.projectId,
      }
  ), [project, appShellContext])
  const roster = useCollaborationRoster(membersScope)

  const viewerRole = projectTabViewerRole(project, roster.viewerRole)
  const canManage = viewerRole === 'owner' || viewerRole === 'manager'

  const handleSaved = useCallback((fresh: { name: string; purpose?: string; instructions?: string; fileEditPolicy?: ProjectFileEditPolicy | null; myRole: ActiveProjectRef['myRole'] }) => {
    setSettingsOpen(false)
    onProjectSaved?.(fresh)
  }, [onProjectSaved])

  // The dialog edits a wire project summary; the bus ref carries the identity
  // and the display fields — the bookkeeping fields are stubs the view never
  // reads (same shape the home card passed). POO-269 D13: a personal project
  // (no enterprise id on the ref) builds the r2 personal summary shape —
  // no organizationEnterpriseId key, contract-literal owner/1 — while an
  // enterprise ref keeps the r1 shape with the live roster count.
  const settingsProject = useMemo((): WireProjectSummary => (
    project.organizationEnterpriseId === undefined
      ? {
        id: project.projectId,
        name: project.name,
        ...(project.purpose !== undefined ? { purpose: project.purpose } : {}),
        ...(project.instructions !== undefined ? { instructions: project.instructions } : {}),
        myRole: 'owner',
        memberCount: 1,
        createdByAccountId: project.accountId,
        organizationProductSpaceId: project.organizationProductSpaceId,
        createdAt: '',
        updatedAt: '',
      }
      : {
        id: project.projectId,
        name: project.name,
        ...(project.purpose !== undefined ? { purpose: project.purpose } : {}),
        ...(project.instructions !== undefined ? { instructions: project.instructions } : {}),
        // POL-379 (POO-358): the r3 policy rides along when the last read
        // spoke r3; unknown (null) stays ABSENT so the summary stays a
        // faithful wire shape and the settings field stays hidden.
        ...(project.fileEditPolicy ? { fileEditPolicy: project.fileEditPolicy } : {}),
        myRole: project.myRole,
        memberCount: roster.totalActiveMembers ?? 1,
        createdByAccountId: project.accountId,
        organizationEnterpriseId: project.organizationEnterpriseId,
        organizationProductSpaceId: project.organizationProductSpaceId,
        createdAt: '',
        updatedAt: '',
      }
  ), [project, roster.totalActiveMembers])

  return (
    <>
      <div
        data-testid="project-tab-sidebar-header"
        // POO-249 PROJ-UI-01: with the TopBar hidden this header drags the
        // window; the settings gear opts out below. When the sidebar is the
        // leftmost visible column on a frameless desktop project tab, pt-9
        // clears the macOS traffic lights (they sit at y≈17..29). `relative`
        // anchors the POO-301 corner button inside the stoplight band.
        className={`relative shrink-0 px-2 pb-1 titlebar-drag-region ${compensateForStoplight ? 'pt-9' : 'pt-2'}`}
      >
        {showCornerHome && compensateForStoplight && (
          // POO-301: the stoplight band exists (macOS frameless) — the button
          // rides it, absolutely positioned at the window x≈90/y≈14 the other
          // column headers' first icon button sits at (measured in the mock).
          <div className="absolute left-[90px] top-[8px]" data-testid="project-corner-home-slot">
            <ProjectTabHomeButton />
          </div>
        )}
        <div className="flex items-start gap-1">
          {showCornerHome && !compensateForStoplight && (
            // POO-301: no stoplight band (non-mac) — inline at the project
            // name row's head, aligned to the name line.
            <div className="mt-[3px] shrink-0" data-testid="project-corner-home-slot">
              <ProjectTabHomeButton />
            </div>
          )}
          <h2
            data-testid="project-tab-name"
            className="min-w-0 flex-1 truncate pt-[3px] text-[14px] font-semibold leading-[1.4] text-foreground"
            title={project.name}
          >
            {project.name}
          </h2>
          <button
            type="button"
            data-testid="project-tab-settings"
            aria-label={t('projectTab.openSettings')}
            aria-haspopup="dialog"
            onClick={() => setSettingsOpen(true)}
            className="titlebar-no-drag inline-flex size-7 shrink-0 items-center justify-center rounded-[6px] text-muted-foreground transition-colors hover:bg-sidebar-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <Settings2 className="size-3.5" aria-hidden="true" />
          </button>
        </div>
        {project.purpose ? (
          <p
            data-testid="project-tab-purpose"
            className="m-0 mt-[2px] truncate text-[12px] leading-[1.5] text-muted-foreground"
            title={project.purpose}
          >
            {project.purpose}
          </p>
        ) : null}
      </div>

      <Dialog open={settingsOpen} onOpenChange={(open) => { if (!open) setSettingsOpen(false) }}>
        <DialogContent
          data-testid="project-tab-settings-dialog"
          style={workbenchStyle}
          overlayStyle={workbenchStyle}
          overlayClassName={clientWorkbenchOverlayClassName}
          className={clientWorkbenchDialogClassName}
        >
          <DialogHeader>
            <DialogTitle>
              {t('poo205.settings.titleNamed', { name: project.name })}
            </DialogTitle>
          </DialogHeader>
          {/* POO-322: the view IS the direct DialogContent child — its body
              scrolls itself and its DialogFooter only gets the border-t /
              px-[20px] / py-[13px] composition as a DIRECT child. No wrapper. */}
          <ProjectSettingsView
            project={settingsProject}
            canManage={canManage}
            onSaved={handleSaved}
          />
        </DialogContent>
      </Dialog>
    </>
  )
}
