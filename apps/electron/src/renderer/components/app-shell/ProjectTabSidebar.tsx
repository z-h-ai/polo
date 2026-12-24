import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Settings2 } from 'lucide-react'
import { useAtomValue, useStore } from 'jotai'

import { peekProjectPanelIntent, projectPanelIntentAtom } from '@/atoms/project-panel-intents'

import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useConfirmDialog } from '@/components/ui/confirm-dialog'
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
 * has reviewable pending proposals. POO-497 PA-UI adds `nav:projectAutomations`
 * — the 自动任务 group (定时任务/触发任务 sub-items ride with the parent),
 * placed after nav:labels by the assembly order (W1-b/W2-b). */
export const PROJECT_TAB_SIDEBAR_IDS = new Set(['nav:allSessions', 'nav:labels', 'nav:projectAutomations', 'nav:projectSkills', 'nav:projectSkillReviews', 'nav:projectPrompts'])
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
}

export function ProjectTabSidebar({ project, onProjectSaved }: ProjectTabSidebarProps) {
  const { t } = useTranslation()
  const workbenchStyle = useClientWorkbenchStyle()
  // POO-383 F6: the shared members store keys on the capabilities form —
  // the optional reader survives the POO-393 corner-home retirement (the
  // corner-home fields are gone; activeWorkspaceId below still needs it).
  const appShellContext = useOptionalAppShellContext()
  // POO-393 U4: the design-system confirm for 放弃未保存的修改 — promise-style
  // ask rendered beside the host (the dialog element mounts next to it).
  // POO-393 fix2: `cancel` is the orphan-confirm backstop's release lever.
  const { requestConfirm, cancel: cancelDirtyConfirm, confirmElement } = useConfirmDialog()

  const [settingsOpen, setSettingsOpen] = useState(false)
  // POO-393 fix2: the 放弃未保存的修改 ask is bound to THIS dialog's lifetime —
  // it only makes sense while the settings dialog is open. The synthetic
  // same-frame race (保存点下 then Esc before the view's passive saving mirror
  // commits: the stale settingsSaving read skips the freeze and asks 放弃;
  // the save then lands and handleSaved's CONTROLLED close takes the dialog
  // down) used to leave that already-pending ask orphaned over the bare
  // project surface — no owner left to resolve it. Whenever the dialog is
  // (or becomes) closed, any pending ask is cancelled (resolved `false` —
  // never a discard write from a dead dialog).
  useEffect(() => {
    if (!settingsOpen) cancelDirtyConfirm()
  }, [settingsOpen, cancelDirtyConfirm])
  // POO-430 U3: the home card ⋯ menu's「重命名/项目设置」lands here. The menu
  // enqueues { projectId, intent: 'settings', nonce, enqueuedAt } into the
  // intent atom and enters the project; THIS sidebar is mounted only for the
  // ACTIVE project tab (AppShell gates it on the projects-bus ref), so
  // matching the intent's projectId against `project.projectId` is per-tab
  // safe: the entered project's own sidebar peeks it and opens its settings
  // dialog; another project's tab (and the members intent) never match, and
  // a mismatched peek leaves the atom untouched for the rightful consumer.
  // When this tab is ALREADY open the effect fires in the same commit the
  // enqueue is observed in; the nonce makes every enqueue a NEW intent
  // object, so closing the dialog and clicking the menu again re-fires (no
  // latch). POO-430 Fix-C: PEEK, don't consume — the atom is left intact so
  // a landing remount re-runs this effect (it depends on the intent object)
  // and re-peeks the still-pending intent, restoring the dialog the old
  // consume-on-read lost when the landing re-render tore it down. The
  // module-level TTL clock armed at enqueue retires the intent 10s after the
  // click, so the dialog never re-pops on some LATER visit to the project.
  // POO-430 Fix-A: peek itself returns false for a TTL-expired intent (no
  // dialog, atom untouched) — residue never pops a panel even before the
  // clock fires.
  const jotaiStore = useStore()
  const panelIntent = useAtomValue(projectPanelIntentAtom)
  // POO-430 Fix-B (review): the「重命名」menu item's settings intent carries
  // focus: 'name' — read straight off the pending intent and handed to the
  // view as autoFocusName. The gear's own open path resets the hint, so a
  // later plain 项目设置 never inherits a rename focus.
  const [settingsFocusName, setSettingsFocusName] = useState(false)
  useEffect(() => {
    if (!panelIntent) return
    if (panelIntent.projectId === project.projectId && panelIntent.intent === 'settings') {
      if (peekProjectPanelIntent(jotaiStore, project.projectId, 'settings')) {
        setSettingsFocusName(panelIntent.focus === 'name')
        setSettingsOpen(true)
      }
    }
  }, [jotaiStore, panelIntent, project.projectId])
  // The settings draft's dirtiness, mirrored up by ProjectSettingsView's
  // onDirtyChange. Closing the dialog over a dirty draft asks 放弃未保存的修改.
  const [settingsDirty, setSettingsDirty] = useState(false)
  const handleSettingsDirtyChange = useCallback((dirty: boolean) => {
    setSettingsDirty(dirty)
  }, [])
  // POO-393 review (C): the in-flight-save mirror (ProjectSettingsView's
  // onSavingChange). While a save is in flight every close path is frozen —
  // the window must not vanish under a pending write.
  const [settingsSaving, setSettingsSaving] = useState(false)
  const handleSettingsSavingChange = useCallback((saving: boolean) => {
    setSettingsSaving(saving)
  }, [])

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
    // POO-393 U4: the save path closes the dialog by setting the state
    // DIRECTLY — a controlled state set never routes through Radix's
    // onOpenChange, so the 放弃确认 below is structurally unreachable from
    // this path (no just-saved latch needed; POO-393 review removed one whose
    // controlled-dialog semantics left it permanently armed and leaking into
    // the NEXT user close).
    setSettingsDirty(false)
    setSettingsOpen(false)
    onProjectSaved?.(fresh)
  }, [onProjectSaved])

  /** POO-393 U4: EVERY USER close path (the dialog X, Esc, outside click)
   * funnels through Radix's onOpenChange(false) — one guard covers all three;
   * the save path never passes here (see handleSaved). A clean dialog closes
   * directly; a dirty one asks 放弃未保存的修改：继续编辑 keeps the dialog
   * open (draft intact), 放弃 closes it WITHOUT saving — and the view
   * remounts fresh from the saved project summary, so reopening shows the
   * SAVED values (the discarded edits are gone, exactly as the confirm
   * states). */
  const handleSettingsOpenChange = useCallback((open: boolean) => {
    if (open) {
      setSettingsOpen(true)
      return
    }
    if (settingsSaving) {
      // POO-393 review (C): a save is in flight — freeze EVERY close path
      // (X / Esc / outside click): neither close nor ask 放弃. The dialog
      // stays until the save lands (handleSaved closes it) or the save fails
      // (saving flips false and the usual dirty guard applies again).
      return
    }
    if (!settingsDirty) {
      setSettingsOpen(false)
      return
    }
    void requestConfirm({
      testId: 'project-settings-dirty-confirm',
      title: t('projectTab.settingsDirtyTitle'),
      description: t('projectTab.settingsDirtyBody'),
      confirmLabel: t('projectTab.dirtyDiscard'),
      cancelLabel: t('projectTab.dirtyContinue'),
      destructive: true,
    }).then((discard) => {
      if (discard) setSettingsOpen(false)
    })
  }, [requestConfirm, settingsDirty, settingsSaving, t])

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
        // POO-393 U1/U2: the header is ordinary chrome again — the permanent
        // TopBar owns the window dragging and the macOS traffic lights, so
        // the POO-249 drag region / stoplight padding and the POO-301 corner
        // 返回首页 button that rode it are gone.
        className="relative shrink-0 px-2 pb-1 pt-2"
      >
        <div className="flex items-start gap-1">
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
            onClick={() => {
              setSettingsFocusName(false)
              setSettingsOpen(true)
            }}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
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

      <Dialog open={settingsOpen} onOpenChange={handleSettingsOpenChange}>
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
            onDirtyChange={handleSettingsDirtyChange}
            onSavingChange={handleSettingsSavingChange}
            autoFocusName={settingsFocusName}
          />
        </DialogContent>
      </Dialog>
      {/* POO-393 U4: the 放弃未保存的修改 confirm element (portal-rendered when
          an ask is pending). */}
      {confirmElement}
    </>
  )
}
