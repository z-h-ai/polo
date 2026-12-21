/**
 * POO-452 B2 (D7) — 圆角刻度守卫（renderer 侧）。
 *
 * 本批范围内不得再出现任意值圆角 `rounded[-<side>]-[<数字>px]`：全部收敛到
 * Tailwind 刻度类（15px 根字号下 xs=1.875 / sm=3.75 / md=5.625 / lg=7.5 /
 * xl=11.25 / 2xl=15，见 Plan D1 映射表；带方位的写法如 rounded-b-[12px] →
 * rounded-b-xl）。`rounded-full`、`rounded-[inherit]` 与非数字任意值不在守卫范围。
 *
 * 扫描范围（Plan §4 第 2 批 renderer 部分）：app-shell（含 input/）、chat、
 * browser、project-context、right-sidebar、info、ui 七棵树 +
 * projects/ProjectSettingsView.tsx + pages/ChatPage.tsx。C/projects 其余与
 * 其它页面属第 1/3 批，不在扫描内。
 *
 * 永久排除（Plan 审查修正节 D7）：
 * - `__tests__` 自身（契约测试断言合法引用旧类名字面量）；
 * - `components/chat/EmptyStateHint.tsx`（组件只被演示场引用，走不到）。
 *
 * 豁免表随单元收缩：U1 落地时列出 U2–U5 尚未改到的文件；对应单元落地时
 * 删除对应行；U7 收尾时必须为空表。
 *
 * 自身用字符串片段拼出模式，不匹配本文件。
 * 运行：`bun test --isolate ./apps/electron/src/renderer/components/app-shell/__tests__/rounded-scale-guard.test.ts`
 */

import { describe, it, expect } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const RENDERER = join(import.meta.dir, '../../..')
const C = join(RENDERER, 'components')

// 拼接以免本文件自匹配。
const PATTERN = new RegExp(['rounded', '(-[a-z]+)?-', '\\[', '\\d+', 'px', '\\]'].join(''))

const WALK_DIRS = [
  'app-shell',
  'chat',
  'browser',
  'project-context',
  'right-sidebar',
  'info',
  'ui',
].map(d => join(C, d))
const SINGLE_FILES = [
  join(C, 'projects/ProjectSettingsView.tsx'),
  join(RENDERER, 'pages/ChatPage.tsx'),
]

/** 永久排除（相对 RENDERER；守卫规则本身，不属于任何单元的欠账）。 */
const PERMANENT_EXCLUSIONS = ['components/chat/EmptyStateHint.tsx']

/**
 * 豁免表（相对 RENDERER，随单元收缩；落地一个单元删一组）。
 * U1 落地时的存量 = U2/U3/U4/U5 尚未施工的文件。
 */
const EXEMPTED_FILES: string[] = [
  // —— U2 输入区（input/**、AttachmentPreview、ActiveOptionBadges）——
  'components/app-shell/ActiveOptionBadges.tsx',
  'components/app-shell/AttachmentPreview.tsx',
  'components/app-shell/input/CompactPermissionModeSelector.tsx',
  'components/app-shell/input/FreeFormInput.tsx',
  'components/app-shell/input/FreeFormInputContextBadge.tsx',
  'components/app-shell/input/InputContainer.tsx',
  'components/app-shell/input/InputErrorBoundary.tsx',
  'components/app-shell/input/ToolbarStatusSlot.tsx',
  'components/app-shell/input/structured/AdminApprovalRequest.tsx',
  'components/app-shell/input/structured/BrowserActionPermissionRequest.tsx',
  'components/app-shell/input/structured/CredentialRequest.tsx',
  'components/app-shell/input/structured/PermissionRequest.tsx',
  'components/app-shell/input/structured/QuestionRequest.tsx',
  // —— U3 消息流与状态（ChatDisplay、AuthRequestCard、ChatPage、C/ui/**）——
  'components/app-shell/ChatDisplay.tsx',
  'components/chat/AuthRequestCard.tsx',
  'pages/ChatPage.tsx',
  'components/ui/CompactSourceSelector.tsx',
  'components/ui/CompactWorkingDirectorySelector.tsx',
  'components/ui/EditPopover.tsx',
  'components/ui/HeaderIconButton.tsx',
  'components/ui/LazyCalendar.tsx',
  'components/ui/PanelHeaderCenterButton.tsx',
  'components/ui/SourceSelectorPopover.tsx',
  'components/ui/TopBarButton.tsx',
  'components/ui/calendar.tsx',
  'components/ui/client-workbench.ts',
  'components/ui/confirm-dialog.tsx',
  'components/ui/entity-icon.tsx',
  'components/ui/entity-list-empty.tsx',
  'components/ui/entity-list.tsx',
  'components/ui/entity-row.tsx',
  'components/ui/flat-panel.tsx',
  'components/ui/label-menu.tsx',
  'components/ui/label-value-popover.tsx',
  'components/ui/mention-badge.tsx',
  'components/ui/mention-menu.tsx',
  'components/ui/metadata-badge.tsx',
  'components/ui/rich-text-input.tsx',
  'components/ui/session-status-menu.tsx',
  'components/ui/slash-command-menu.tsx',
  'components/ui/sortable-list.tsx',
  'components/ui/styled-context-menu.tsx',
  'components/ui/workbench-controls.tsx',
  // —— U4 面板框架（会话列表件等；圆角常量在 panel-constants.ts 无类名）——
  'components/app-shell/CompactSessionListFilter.tsx',
  'components/app-shell/CompactSessionMenu.tsx',
  'components/app-shell/CompactWorkspaceSwitcher.tsx',
  'components/app-shell/SessionInfoPopover.tsx',
  // —— U5 面板内容（browser、project-context、right-sidebar、info、ProjectSettingsView）——
  'components/browser/BrowserAreaEntry.tsx',
  'components/browser/BrowserAreaNavRow.tsx',
  'components/browser/BrowserAreaTabStrip.tsx',
  'components/browser/BrowserFindBar.tsx',
  'components/browser/BrowserTabBadge.tsx',
  'components/browser/BrowserToolbar.tsx',
  'components/browser/FactEntryTabContent.tsx',
  'components/browser/FileOsActionButtons.tsx',
  'components/browser/FileTabContent.tsx',
  'components/browser/FileTabStatusFaces.tsx',
  'components/browser/ProjectFileTabContent.tsx',
  'components/browser/ProjectFileViewer.tsx',
  'components/browser/UnsupportedFileNotice.tsx',
  'components/info/AutoRulesDataTable.tsx',
  'components/info/Info_Alert.tsx',
  'components/info/Info_Badge.tsx',
  'components/info/Info_Markdown.tsx',
  'components/info/Info_Page.tsx',
  'components/info/Info_Section.tsx',
  'components/info/LabelsDataTable.tsx',
  'components/info/PermissionsDataTable.tsx',
  'components/project-context/AssetMentionPopover.tsx',
  'components/project-context/AssetRow.tsx',
  'components/project-context/AssetUploadDialog.tsx',
  'components/project-context/AssetVersionsPopover.tsx',
  'components/project-context/EntryEditor.tsx',
  'components/project-context/EntryHistoryPopover.tsx',
  'components/project-context/FactDetailPanel.tsx',
  'components/project-context/FactListItem.tsx',
  'components/project-context/ProjectCapabilityNotice.tsx',
  'components/project-context/ProjectConversationEmptyState.tsx',
  'components/project-context/ProjectFactsTrashSection.tsx',
  'components/project-context/ProjectFileLibrary.tsx',
  'components/project-context/ProjectMembersPanel.tsx',
  'components/project-context/ProjectTrashView.tsx',
  'components/project-context/RelatedEntriesBox.tsx',
  'components/project-context/SaveToProjectDialogs.tsx',
  'components/project-context/batch-upload/BatchUploadView.tsx',
  'components/projects/ProjectSettingsView.tsx',
  'components/right-sidebar/SessionFilesSection.tsx',
]

function walk(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const stat = statSync(full)
    if (stat.isDirectory()) {
      if (entry === '__tests__') continue
      walk(full, acc)
    } else if (/\.(ts|tsx)$/.test(entry)) {
      acc.push(full)
    }
  }
  return acc
}

describe('POO-452 B2 D7 — renderer 批内圆角全部在刻度上（rounded-[Npx] = 0，豁免表随单元收缩）', () => {
  it('扫描批内七棵树与两个单文件；不在豁免表的文件出现任意值圆角即失败', () => {
    const files = [...WALK_DIRS.flatMap(d => walk(d)), ...SINGLE_FILES]
    expect(files.length).toBeGreaterThan(150)

    const offenders: string[] = []
    for (const file of files) {
      const rel = relative(RENDERER, file)
      if (PERMANENT_EXCLUSIONS.includes(rel)) continue
      if (EXEMPTED_FILES.includes(rel)) continue
      const content = readFileSync(file, 'utf-8')
      if (PATTERN.test(content)) offenders.push(rel)
    }
    expect(offenders).toEqual([])
  })

  it('豁免表与扫描现状一致（表内文件都确实还带任意值圆角，防止过期行残留）', () => {
    for (const rel of EXEMPTED_FILES) {
      const content = readFileSync(join(RENDERER, rel), 'utf-8')
      expect(
        PATTERN.test(content),
        `${rel} 已不带任意值圆角——从豁免表删掉这行`
      ).toBe(true)
    }
  })
})
