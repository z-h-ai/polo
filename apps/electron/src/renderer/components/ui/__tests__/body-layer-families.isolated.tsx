/**
 * POO-449 U2 — every registered body-layer FAMILY, parameterized:
 *
 * for each family: mounted inside the `polo-surface` scope with its layer
 * open → `listBodyLayers('polo-surface')` carries the family's label and the
 * portal DOM exists → `dismissBodyLayers('polo-surface')` → the portal DOM
 * is gone and the family's `open` flipped false (the controlled families
 * report the close through onOpenChange). The loop ends with the 误伤 probe:
 * the same mount OUTSIDE the scope provider registers with `scope: null` and
 * survives the dismiss untouched.
 *
 * Run per-file: `bun test ./apps/electron/src/renderer/components/ui/__tests__/body-layer-families.isolated.tsx`
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}
HTMLElement.prototype.scrollIntoView ??= () => {}
if (typeof (globalThis as Record<string, unknown>).ResizeObserver === 'undefined') {
  ;(globalThis as Record<string, unknown>).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
}

// Vite-only leaves in the barrel graph (same set as the other ui suites).
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))
mock.module('@extend-ai/react-xlsx/duke_sheets_wasm_bg.wasm?url', () => ({ default: 'data:application/wasm,' }))
// Theme stand-in (ThemeContext pulls Vite's import.meta.glob) — useTheme
// returns a light theme because LabelIcon (LabelMenu family) reads it.
mock.module('@/context/ThemeContext', () => ({
  useOptionalTheme: () => undefined,
  useTheme: () => ({ isDark: false }),
}))
// The members panel's workbench class hooks (same stub set as its own suite).
mock.module('@/components/ui/client-workbench', () => ({
  clientWorkbenchFocusClassName: '',
  clientWorkbenchDialogClassName: '',
  clientWorkbenchOverlayClassName: '',
  clientWorkbenchMenuClassName: '',
  clientWorkbenchPrimaryClassName: '',
  clientWorkbenchButtonClassName: '',
  clientWorkbenchDestructiveClassName: '',
  useClientWorkbenchStyle: () => ({}),
  useClientMaterialScope: () => ({}),
}))
// EditPopover's context graph (same stub set as the space-gate suite) — the
// REAL popover/dialog wrappers stay production-real here.
mock.module('@/context/EscapeInterruptContext', () => ({
  useEscapeInterrupt: () => ({ handleEscapePress: () => false }),
}))
mock.module('@/components/app-shell/ChatDisplay', () => ({
  ChatDisplay: () => createElement('div', { 'data-testid': 'chat-display-stub' }),
}))
mock.module('@/components/ui/useEditPopoverSessionRestore', () => ({
  EditPopoverRestoreUnavailableError: class extends Error {},
  useEditPopoverSessionRestore: (options: { createPopoverSession: () => Promise<string> }) => ({
    inlineSessionId: null,
    restoring: false,
    ensureSessionForSend: options.createPopoverSession,
  }),
}))
mock.module('@/context/AppShellContext', () => ({
  useActiveWorkspace: () => ({ id: 'ws-1', name: 'Workspace One', rootPath: '/tmp/ws-1' }),
  useSession: () => null,
  usePendingPermission: () => null,
  usePendingCredential: () => null,
  usePendingQuestion: () => null,
  useAppShellContext: () => ({
    onCreateSession: async () => { throw new Error('not used here') },
    onCreateEditPopoverSession: async () => ({ id: 'popover-session-1' }),
    onSendMessage: () => {},
    onRespondToPermission: async () => {},
    onRespondToCredential: async () => {},
    onRespondToQuestion: async () => {},
    onGetEditPopoverPendingQuestion: async () => null,
  }),
}))
// The wire calls the pc/pm surfaces issue on mount — resolve empty sets.
Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    getHomeDir: async () => '/Users/tester',
    pcListAssetVersions: async () => ({ currentVersion: 1, versions: [] }),
    pcListEntryVersions: async () => ({ currentVersion: 1, versions: [] }),
    pcDownloadAsset: async () => ({ savedPath: '/Users/tester/Downloads/x' }),
    pcListProjectMembers: async () => ({ contractVersion: 'poo205-contract-r1', projectId: 'pj-1', members: [] }),
    pmListProjectMembers: async () => ({ contractVersion: 'poo205-contract-r1', projectId: 'pj-1', members: [] }),
    pmListOrganizationColleagues: async () => ({ contractVersion: 'poo205-contract-r1', colleagues: [], nextCursor: null }),
  },
})

import { createElement, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { FileText, FolderOpen } from 'lucide-react'

setupI18n()
void i18n.changeLanguage('zh-Hans')

const { cleanup, fireEvent, render, waitFor } = await import('@testing-library/react')

// packages/ui — by real file path (the repo's component-test pattern).
const uiRoot = new URL('../../../../../../../packages/ui/src/', import.meta.url).pathname
const requirePath = (p: string) => require(`${uiRoot}${p}`)
const { BodyLayerScopeProvider } = requirePath('context/body-layer-scope.tsx')
const {
  listBodyLayers,
  resetBodyLayersForTests,
  dismissBodyLayers,
  POLO_SURFACE_SCOPE,
} = requirePath('lib/body-layer-registry.ts')
const { SimpleDropdown, SimpleDropdownItem } = requirePath('components/ui/SimpleDropdown.tsx')
const { DropdownMenu: StyledDropdownMenu, DropdownMenuTrigger, StyledDropdownMenuContent, StyledDropdownMenuItem } = requirePath('components/ui/StyledDropdown.tsx')
const { Select, SelectTrigger, SelectContent, SelectItem, SelectValue } = requirePath('components/ui/Select.tsx')
const { Drawer, DrawerPortal, DrawerContent, DrawerHeader, DrawerTitle } = requirePath('components/ui/drawer.tsx')
const { PreviewOverlay } = requirePath('components/overlay/PreviewOverlay.tsx')
const { FullscreenOverlayBase } = requirePath('components/overlay/FullscreenOverlayBase.tsx')
const { FullscreenOverlayBaseHeader } = requirePath('components/overlay/FullscreenOverlayBaseHeader.tsx')
const { FilterableSelectPopover } = requirePath('components/ui/FilterableSelectPopover.tsx')
const { FileLinkContextMenu } = requirePath('components/markdown/FileLinkContextMenu.tsx')
const { AnnotationIslandMenu } = requirePath('components/annotations/AnnotationIslandMenu.tsx')
const { PlatformProvider } = requirePath('context/PlatformContext.tsx')

// electron renderer wrappers + usage points — the REAL implementations.
const { Dialog, DialogContent, DialogTitle } = await import('@/components/ui/dialog')
const { Popover, PopoverTrigger, PopoverContent } = await import('@/components/ui/popover')
const { DropdownMenu, DropdownMenuTrigger: AppDropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } = await import('@/components/ui/dropdown-menu')
const { ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem } = await import('@/components/ui/context-menu')
const { InlineMentionMenu } = await import('@/components/ui/mention-menu')
const { InlineLabelMenu } = await import('@/components/ui/label-menu')
const { InlineSlashCommand } = await import('@/components/ui/slash-command-menu')
const { InlineSkillMention } = await import('@/components/ui/skill-mention-menu')
const { EditPopover } = await import('@/components/ui/EditPopover')
const { ComposerPlusMenu, ComposerPlusDrawer } = await import('@/components/app-shell/input/composer-plus-menu')
const { AssetVersionsPopover } = await import('@/components/project-context/AssetVersionsPopover')
const { EntryHistoryPopover } = await import('@/components/project-context/EntryHistoryPopover')
const { AssetMentionPopover } = await import('@/components/project-context/AssetMentionPopover')
const { ProjectMembersPanel } = await import('@/components/project-context/ProjectMembersPanel')

const PC_SCOPE = { workspaceId: 'ws', productSpaceId: 'ps', projectId: 'pj' }

interface FamilyCase {
  /** The label the registration uses — what the owner sees. */
  label: string
  /** The portal DOM marker asserted present while open and gone after. */
  marker: string
  /** Build the family; controlled families read (open, setOpen). */
  render: (open: boolean, setOpen: (next: boolean) => void) => ReactNode
  /** Only for internal-open families (SimpleDropdown / context menus). */
  openAction?: () => void
  /** Internal-open families: the dismiss evidence is the DOM removal (the
   * FamilyHost holder does not track their state). */
  internalOpen?: boolean
}

const FAMILIES: FamilyCase[] = [
  // ── apps/electron wrapper roots ──────────────────────────────────────────
  {
    label: 'Dialog',
    marker: '[data-slot="dialog-content"]',
    render: (open, setOpen) => createElement(Dialog, { open, onOpenChange: setOpen },
      createElement(DialogContent, null, createElement(DialogTitle, null, '重命名'))),
  },
  {
    label: 'Popover',
    marker: '[data-slot="popover-content"]',
    render: (open, setOpen) => createElement(Popover, { open, onOpenChange: setOpen },
      createElement(PopoverTrigger, { asChild: true }, createElement('button', { type: 'button' }, '触发')),
      createElement(PopoverContent, null, createElement('span', null, '气泡内容'))),
  },
  {
    label: 'DropdownMenu',
    marker: '[data-slot="dropdown-menu-content"]',
    render: (open, setOpen) => createElement(DropdownMenu, { open, onOpenChange: setOpen },
      createElement(AppDropdownMenuTrigger, { asChild: true }, createElement('button', { type: 'button' }, '菜单')),
      createElement(DropdownMenuContent, null, createElement(DropdownMenuItem, null, '条目'))),
  },
  {
    // Radix ContextMenu.Root is uncontrolled-only: the wrapper keeps a mirror
    // of Radix's onOpenChange notifications, the real portal opens via the
    // trigger's contextmenu event, and the owner's close remounts the root
    // (see the wrapper's note).
    label: 'ContextMenu',
    marker: '[role="menu"]',
    render: (open, setOpen) => createElement(ContextMenu, { open, onOpenChange: setOpen },
      createElement(ContextMenuTrigger, null, createElement('span', { 'data-testid': 'ctx-target' }, '右键目标')),
      createElement(ContextMenuContent, null, createElement(ContextMenuItem, null, '条目'))),
    openAction: () => fireEvent.contextMenu(document.querySelector('[data-testid="ctx-target"]') as HTMLElement),
  },
  {
    // vaul-based drawers keep a `data-state=closed` node during (and, in this
    // no-animation environment, after) their exit — the OPEN layer leaving
    // the DOM is the observable.
    label: 'Drawer',
    marker: '[data-slot="drawer-content"][data-state="open"]',
    render: (open, setOpen) => createElement(Drawer, { open, onOpenChange: setOpen },
      createElement(DrawerPortal, null,
        createElement(DrawerContent, null, createElement(DrawerHeader, null, createElement(DrawerTitle, null, '抽屉'))))),
  },
  // ── review P1-1: UNCONTROLLED forms of the three menu families ───────────
  // The dominant app usage has NO open prop: the wrapper's own open mirror
  // (kept from onOpenChange) is what registers, and the owner's dismiss
  // remounts the root (key nonce). Opened here through the real trigger path.
  {
    label: 'DropdownMenu',
    marker: '[data-slot="dropdown-menu-content"]',
    render: () => createElement(DropdownMenu, null,
      createElement(AppDropdownMenuTrigger, { asChild: true }, createElement('button', { type: 'button', 'data-testid': 'dd-uncontrolled-trigger' }, '菜单')),
      createElement(DropdownMenuContent, null, createElement(DropdownMenuItem, null, '条目'))),
    openAction: () => {
      // Radix dropdown triggers open on the pointer-down path (the same
      // sequence the OverlayFilePathDropdownMenu case uses).
      const trigger = document.querySelector('[data-testid="dd-uncontrolled-trigger"]') as HTMLElement
      fireEvent.pointerDown(trigger, { button: 0, pointerId: 1 })
      fireEvent.pointerUp(trigger, { button: 0, pointerId: 1 })
      fireEvent.click(trigger)
    },
    internalOpen: true,
  },
  {
    label: 'ContextMenu',
    marker: '[role="menu"]',
    render: () => createElement(ContextMenu, null,
      createElement(ContextMenuTrigger, null, createElement('span', { 'data-testid': 'ctx-uncontrolled-target' }, '右键目标')),
      createElement(ContextMenuContent, null, createElement(ContextMenuItem, null, '条目'))),
    openAction: () => fireEvent.contextMenu(document.querySelector('[data-testid="ctx-uncontrolled-target"]') as HTMLElement),
    internalOpen: true,
  },
  {
    label: 'Select',
    marker: '[data-slot="select-content"]',
    render: () => createElement(Select, null,
      createElement(SelectTrigger, { 'data-testid': 'select-uncontrolled-trigger' }, createElement(SelectValue, null)),
      createElement(SelectContent, null, createElement(SelectItem, { value: 'a' }, '甲'))),
    openAction: () => {
      // Radix select triggers open on the pointer-down path.
      const trigger = document.querySelector('[data-testid="select-uncontrolled-trigger"]') as HTMLElement
      fireEvent.pointerDown(trigger, { button: 0, pointerId: 1, pointerType: 'mouse' })
      fireEvent.pointerUp(trigger, { button: 0, pointerId: 1, pointerType: 'mouse' })
      fireEvent.click(trigger)
    },
    internalOpen: true,
  },
  {
    // The packages/ui dropdown twin — TurnCard / AcceptPlanDropdown /
    // TableExportDropdown / MarkdownDatatableBlock / ItemNavigator all use it
    // exactly like this (no open prop).
    label: 'StyledDropdownMenu',
    marker: '[data-slot="dropdown-menu-content"]',
    render: () => createElement(StyledDropdownMenu, null,
      createElement(DropdownMenuTrigger, { asChild: true }, createElement('button', { type: 'button', 'data-testid': 'styled-uncontrolled-trigger' }, 'styled')),
      createElement(StyledDropdownMenuContent, null, createElement(StyledDropdownMenuItem, null, '条目'))),
    openAction: () => {
      const trigger = document.querySelector('[data-testid="styled-uncontrolled-trigger"]') as HTMLElement
      fireEvent.pointerDown(trigger, { button: 0, pointerId: 1 })
      fireEvent.pointerUp(trigger, { button: 0, pointerId: 1 })
      fireEvent.click(trigger)
    },
    internalOpen: true,
  },
  // ── packages/ui families ─────────────────────────────────────────────────
  {
    label: 'SimpleDropdown',
    marker: '[data-simple-dropdown-item]',
    render: () => createElement(SimpleDropdown, {
      trigger: createElement('button', { type: 'button', 'data-testid': 'sd-trigger' }, '菜单'),
    }, createElement(SimpleDropdownItem, { onClick: () => {} }, '条目')),
    openAction: () => fireEvent.click(document.querySelector('[data-testid="sd-trigger"]') as HTMLElement),
    internalOpen: true,
  },
  {
    label: 'StyledDropdownMenu',
    marker: '[data-slot="dropdown-menu-content"]',
    render: (open, setOpen) => createElement(StyledDropdownMenu, { open, onOpenChange: setOpen },
      createElement(DropdownMenuTrigger, { asChild: true }, createElement('button', { type: 'button' }, 'styled')),
      createElement(StyledDropdownMenuContent, null, createElement(StyledDropdownMenuItem, null, '条目'))),
  },
  {
    label: 'Select',
    marker: '[data-slot="select-content"]',
    render: (open, setOpen) => createElement(Select, { open, onOpenChange: setOpen },
      createElement(SelectTrigger, null, createElement(SelectValue, null)),
      createElement(SelectContent, null, createElement(SelectItem, { value: 'a' }, '甲'))),
  },
  {
    label: 'PreviewOverlay',
    marker: '[data-testid="preview-overlay-body"]',
    render: (open, setOpen) => createElement(PreviewOverlay, {
      isOpen: open,
      onClose: () => setOpen(false),
      typeBadge: { icon: FileText, label: 'TXT', variant: 'default' as never },
    }, createElement('div', { 'data-testid': 'preview-overlay-body' })),
  },
  {
    label: 'FullscreenOverlayBase',
    marker: '[data-testid="fullscreen-overlay-body"]',
    render: (open, setOpen) => createElement(FullscreenOverlayBase, {
      isOpen: open,
      onClose: () => setOpen(false),
    }, createElement('div', { 'data-testid': 'fullscreen-overlay-body' })),
  },
  {
    label: 'FilterableSelectPopover',
    marker: '[data-testid="filterable-row"]',
    render: (open, setOpen) => {
      const anchor = { current: document.createElement('button') } as React.RefObject<HTMLElement | null>
      return createElement(FilterableSelectPopover, {
        open,
        onOpenChange: setOpen,
        anchorRef: anchor,
        items: ['甲', '乙'],
        getKey: (item: string) => item,
        getLabel: (item: string) => item,
        isSelected: () => false,
        onToggle: () => {},
        renderItem: (item: string) => createElement('span', { 'data-testid': 'filterable-row' }, item),
        filterPlaceholder: '筛选',
      })
    },
  },
  {
    label: 'FileLinkContextMenu',
    marker: '[role="menu"]',
    render: () => createElement(PlatformProvider, {
      actions: { onRevealInFinder: () => {}, fileManagerName: 'Finder' } as never,
    }, createElement(FileLinkContextMenu, { path: '/tmp/report.md' },
      createElement('span', { 'data-testid': 'file-link-target' }, '文件链接'))),
    openAction: () => fireEvent.contextMenu(document.querySelector('[data-testid="file-link-target"]') as HTMLElement),
    internalOpen: true,
  },
  {
    // The badge's REACHABLE menu is the left-click dropdown (the right-click
    // ContextMenu.Trigger's handler is dropped by the asChild chain — see the
    // component's note); the dropdown's registration is the controlled mirror.
    label: 'OverlayFilePathDropdownMenu',
    marker: '[data-slot="dropdown-menu-content"]',
    render: () => createElement(PlatformProvider, {
      actions: { onRevealInFinder: () => {}, fileManagerName: 'Finder' } as never,
    }, createElement(FullscreenOverlayBaseHeader, {
      onClose: () => {},
      filePath: '/tmp/report.md',
    })),
    openAction: () => {
      // A REAL pointer open on the dual-trigger badge (its title is the path):
      // pointer down → pointer up → click (the mouse path Radix opens on).
      const badge = document.querySelector('[title="/tmp/report.md"]') as HTMLElement | null
      fireEvent.pointerDown(badge as HTMLElement, { button: 0, pointerId: 1 })
      fireEvent.pointerUp(badge as HTMLElement, { button: 0, pointerId: 1 })
      fireEvent.click(badge as HTMLElement)
    },
    internalOpen: true,
  },
  {
    label: 'AnnotationIslandMenu',
    marker: '[data-ca-annotation-island="true"]',
    render: (open, setOpen) => createElement(
      AnnotationIslandMenu as unknown as (props: Record<string, unknown>) => ReactElement | null,
      {
        anchor: open ? { x: 300, y: 300 } : null,
        sourceKey: 's1',
        replayNonce: 0,
        isVisible: true,
        activeView: 'compact',
        mode: 'edit',
        draft: '',
        onDraftChange: () => {},
        onOpenFollowUp: () => {},
        onCancel: () => setOpen(false),
        onRequestEdit: () => {},
        onSubmit: () => {},
        transitionConfig: {},
      },
    ),
  },
  // ── electron usage points ────────────────────────────────────────────────
  {
    label: 'MentionMenu',
    marker: '[data-inline-menu]',
    render: (open, setOpen) => createElement(InlineMentionMenu, {
      open,
      onOpenChange: setOpen,
      sections: [{ id: 'files', label: '文件', items: [{ id: 'f1', type: 'file' as const, label: '报告.md' }] }],
      onSelect: () => {},
      position: { x: 200, y: 400 },
    } as never),
  },
  {
    label: 'LabelMenu',
    marker: '[data-inline-menu]',
    render: (open, setOpen) => createElement(InlineLabelMenu, {
      open,
      onOpenChange: setOpen,
      items: [{ id: 'label-1', label: '紧急', config: { id: 'c1', name: '紧急', color: '#ef4444' } }],
      onSelect: () => {},
      position: { x: 200, y: 400 },
    } as never),
  },
  {
    label: 'SlashCommandMenu',
    marker: '[data-inline-menu]',
    render: (open, setOpen) => createElement(InlineSlashCommand, {
      open,
      onOpenChange: setOpen,
      sections: [{ id: 'built-in', items: [{ id: 'cmd:test', title: '测试命令', run: () => {} }] }],
      onSelectCommand: () => {},
      onSelectFolder: () => {},
      position: { x: 200, y: 400 },
      composerWidth: 480,
    } as never),
  },
  {
    label: 'SkillMentionMenu',
    marker: '[data-testid="inline-skill-mention"]',
    render: (open, setOpen) => createElement(InlineSkillMention, {
      open,
      onOpenChange: setOpen,
      skills: [{ slug: 's1', name: '技能一', description: null, icon: null, source: 'project', skillId: null, spaceName: null }],
      onSelect: () => {},
      position: { x: 200, y: 400 },
      composerWidth: 480,
    } as never),
  },
  {
    label: 'EditPopover',
    marker: '[data-slot="popover-content"]',
    render: (open, setOpen) => createElement(EditPopover, {
      trigger: createElement('button', { type: 'button' }, '编辑'),
      context: { label: '权限设置', filePath: '/tmp/ws-1/permissions.json' },
      open,
      onOpenChange: setOpen,
    } as never),
  },
  {
    label: 'ComposerPlusMenuPanel',
    marker: '[data-testid="composer-plus-panel"]',
    render: (open, setOpen) => {
      const anchor = { current: document.createElement('button') } as React.RefObject<HTMLElement | null>
      return createElement(ComposerPlusMenu, {
        open,
        onOpenChange: setOpen,
        anchorRef: anchor,
        composerWidth: 480,
        onUpload: () => {},
        onMentionFile: () => {},
        skills: [],
        onPickSkill: () => {},
      } as never)
    },
  },
  {
    label: 'ComposerPlusMenuDrawer',
    marker: '[data-slot="drawer-content"][data-state="open"]',
    render: (open, setOpen) => createElement(ComposerPlusDrawer, {
      open,
      onOpenChange: setOpen,
      onUpload: () => {},
      onMentionFile: () => {},
      skills: [],
      onPickSkill: () => {},
    } as never),
  },
  {
    label: 'AssetVersionsPopover',
    marker: '[data-testid="pc-versions-overlay"]',
    render: (open, setOpen) => createElement(AssetVersionsPopover, {
      scope: PC_SCOPE as never,
      asset: open ? ({
        id: 'f-1', name: '报告.md', tags: [], uploaderUserId: 'u', uploaderDisplayName: '甲',
        source: { kind: 'file', note: null }, status: 'active', currentVersion: 1, revision: 1, pinned: false,
      } as never) : null,
      onClose: () => setOpen(false),
    } as never),
  },
  {
    label: 'EntryHistoryPopover',
    marker: '[data-testid="pc-entry-history-overlay"]',
    render: (open, setOpen) => createElement(EntryHistoryPopover, {
      scope: PC_SCOPE as never,
      entry: open ? ({
        id: 'e-1', title: '事实一', kind: 'text', status: 'active', revision: 1, updatedAt: '2026-12-01T00:00:00.000Z',
      } as never) : null,
      onClose: () => setOpen(false),
      onRestored: () => {},
    } as never),
  },
  {
    label: 'AssetMentionPopover',
    marker: '[data-testid="pc-mention-popover"]',
    render: (open, setOpen) => createElement(AssetMentionPopover, {
      state: {
        isOpen: open,
        options: [],
        isLoading: false,
        degraded: false,
        selectedIndex: 0,
        position: { x: 200, y: 300 },
        query: '',
        face: 'empty',
        extraGroups: [],
        selectableCount: 0,
        handleInputChanged: () => false,
        handleKeyDown: () => false,
        chooseActive: () => {},
        choose: () => {},
        close: () => setOpen(false),
      } as never,
      onChoose: () => {},
    } as never),
  },
  {
    label: 'ProjectMembersPanelDrawer',
    marker: '[data-testid="project-members-panel"][data-mode="drawer"]',
    render: (open, setOpen) => createElement(ProjectMembersPanel, {
      open,
      mode: 'drawer' as never,
      scope: { accountId: 'a', productSpaceId: 'ps', organizationEnterpriseId: 'ent', projectId: 'pj' } as never,
      projectName: '项目',
      roster: {
        scopeKey: 'test', query: '', members: [], allMembers: [], totalActiveMembers: null,
        viewerRole: 'owner', enterpriseName: null, nextCursor: null, loading: false, loadingMore: false,
        errorKey: null, search: () => {}, loadMore: () => {}, retry: () => {}, reload: async () => {},
      } as never,
      onClose: () => setOpen(false),
    } as never),
  },
]

/** Mounts one family inside (or outside) the polo scope; exposes the live
 * `open` fact through the shared holder so the loop can assert the flip. */
const openState: { open: boolean; setOpen: ((next: boolean) => void) | null } = { open: true, setOpen: null }

function FamilyHost({ case: familyCase, scoped }: { case: FamilyCase; scoped: boolean }) {
  const [open, setOpen] = useState(true)
  const once = useRef(false)
  if (!once.current) {
    once.current = true
    openState.open = open
    openState.setOpen = setOpen
  }
  openState.open = open
  const body = familyCase.render(open, setOpen)
  return scoped
    ? createElement(BodyLayerScopeProvider, { scope: POLO_SURFACE_SCOPE }, body)
    : createElement('div', null, body)
}

function mountFamily(familyCase: FamilyCase, scoped: boolean) {
  openState.open = true
  openState.setOpen = null
  render(createElement(I18nextProvider, { i18n }, createElement(FamilyHost, { case: familyCase, scoped })))
  familyCase.openAction?.()
}

beforeEach(() => {
  resetBodyLayersForTests()
})

afterEach(() => {
  cleanup()
  resetBodyLayersForTests()
})

describe('body-layer families (POO-449 U2)', () => {
  for (const familyCase of FAMILIES) {
    it(`[${familyCase.label}] registers while open; the owner's dismiss closes it and flips open false`, async () => {
      mountFamily(familyCase, true)

      // Open → the family's label is in the owner's scope list and the
      // portal DOM exists. (Boolean probes in waitFor — never hand a live
      // element to expect(): a failure dump of a Radix layer is megabytes.)
      await waitFor(() => {
        expect(listBodyLayers(POLO_SURFACE_SCOPE).map((entry: { label: string }) => entry.label)).toContain(familyCase.label)
      })
      await waitFor(() => {
        expect(document.querySelector(familyCase.marker) !== null).toBe(true)
      })

      // The OWNER dismisses (SurfaceLeaveDismiss's call shape).
      const closed = dismissBodyLayers(POLO_SURFACE_SCOPE)
      expect(closed).toBeGreaterThanOrEqual(1)

      // The portal DOM is gone and the family reported the close.
      await waitFor(() => {
        expect(document.querySelector(familyCase.marker) === null).toBe(true)
      })
      if (!familyCase.internalOpen) {
        expect(openState.open).toBe(false)
      }
      expect(listBodyLayers(POLO_SURFACE_SCOPE)).toHaveLength(0)
    })
  }

  it('scope isolation: the same family mounted OUTSIDE the provider is not dismissed', async () => {
    const familyCase = FAMILIES[0] as FamilyCase // Dialog
    mountFamily(familyCase, false)

    // Registered — but with scope null (unowned), not the polo scope.
    await waitFor(() => {
      expect(listBodyLayers(null).map((entry: { label: string }) => entry.label)).toContain('Dialog')
    })
    expect(listBodyLayers(POLO_SURFACE_SCOPE)).toHaveLength(0)
    expect(document.querySelector(familyCase.marker) !== null).toBe(true)

    dismissBodyLayers(POLO_SURFACE_SCOPE)
    expect(openState.open).toBe(true)
    expect(document.querySelector(familyCase.marker) !== null).toBe(true)
  })
})

// Keep the tree-shaking honest: FolderOpen rides the FileLinkContextMenu
// stub's import surface (bun link-checks named imports even when unused).
void FolderOpen
