/**
 * POO-452 B2 (D7) — 圆角刻度守卫（renderer 侧）；POO-453 B3 (D7) 扩建为终批全量。
 *
 * 本批范围内不得再出现任意值圆角 `rounded[-<side>]-[<数字>px]`：全部收敛到
 * Tailwind 刻度类（15px 根字号下 xs=1.875 / sm=3.75 / md=5.625 / lg=7.5 /
 * xl=11.25 / 2xl=15，见 Plan D1 映射表；带方位的写法如 rounded-b-[12px] →
 * rounded-b-xl）。`rounded-full`、`rounded-[inherit]` 与非数字任意值不在守卫范围。
 *
 * 扫描范围（POO-452 B2 §4 + POO-453 B3 D7 扩建）：app-shell（含 input/）、chat、
 * browser、project-context、right-sidebar、info、ui 七棵树 + circles、
 * project-skills、project-prompts、automations、onboarding、product-space、
 * messaging、workspace、support、apisetup、settings、tab-browser 十二棵树 +
 * projects/ProjectSettingsView.tsx + pages/ChatPage.tsx + pages/settings/** +
 * pages/SkillInfoPage.tsx + App.tsx + utils/session.ts。
 *
 * 永久排除（Plan 审查修正节 D7；Q18 死代码不改不删）：
 * - `__tests__` 自身（契约测试断言合法引用旧类名字面量）；
 * - `components/chat/EmptyStateHint.tsx`（组件只被演示场引用，走不到）；
 * - B3 Q18：`components/tab-browser/AllAppsView.tsx`、
 *   `components/tab-browser/ManageHomeAppsDialog.tsx`、
 *   `components/tab-browser/OrganizationAppCard.tsx`、
 *   `components/tab-browser/AppIcon.tsx`、
 *   `components/settings/SettingsEditRow.tsx`（D6：组件无引用）、
 *   `components/workspace/WorkspaceCreationScreen.tsx`（仅被无挂载的
 *   WorkspaceSwitcher / CompactWorkspaceSwitcher 引用）、
 *   `components/icons/ConnectionIcon.tsx`。
 *
 * 行内豁免标记（B3 D1 唯一圆角豁免：应用图标 tile 42px 方 + 13px 角，Q14-A，
 * 角是图标形状的组成部分）：类名同行带 `uio3-exempt: <原因>` 注释即放行，
 * 仅同行生效；原因是文字引用的注释不算标记。
 *
 * 豁免表随单元收缩（B3 D7）：U0 落地时列全量待改文件（U1–U6 各组）；
 * 对应单元落地时删除对应行；U6 收口时表清空并恢复「表为空」断言。
 *
 * 另有反向断言：`rounded-` 后缀必须在刻度白名单（xs/sm/md/lg/xl/2xl × 方位
 * 前缀 t/b/l/r/tl/tr/bl/br 与逻辑方位 s/e/ss/se/es/ee，配 full/none 关键字）
 * 内，抓字母重复的无效类名（复审修正新增，POO-452 B2）。
 * 守卫语义（复核裁决）：注释里的旧类名是文字引用不算使用——剥注释用
 * TypeScript 解析器取真实注释区间（字符串/模板串/正则字面量/JSX 文本内的
 * `//` 与注释符不吞真实类名，注入探针已入库为自测），prose 不再误报；
 * B3 起带豁免标记的注释保留原文（标记行放行）。
 *
 * 自身用字符串片段拼出模式，不匹配本文件。
 * 运行：`bun test --isolate ./apps/electron/src/renderer/components/app-shell/__tests__/rounded-scale-guard.test.ts`
 */

import { describe, it, expect } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'

const RENDERER = join(import.meta.dir, '../../..')
const C = join(RENDERER, 'components')

// 拼接以免本文件自匹配。
const PATTERN = new RegExp(['rounded', '(-[a-z]+)?-', '\\[', '\\d+', 'px', '\\]'].join(''))

/**
 * 复审修正反向断言：`rounded-` 后缀必须在刻度白名单内——刻度 xs/sm/md/lg/xl/2xl、
 * 方位前缀 t/b/l/r/tl/tr/bl/br 与逻辑方位 s/e/ss/se/es/ee（配刻度或 full/none
 * 关键字）；`[...]` 任意值形态由上面的 PATTERN 守卫。字母重复的无效类名（如
 * rounded-b-b-xl / rounded-l-l-md，Tailwind 不生成 CSS、角上等于没圆角）
 * 在这里被抓住。
 */
const SCALE_WHITELIST = new Set(['xs', 'sm', 'md', 'lg', 'xl', '2xl'])
const DIRECTION_PREFIXES = new Set(['t', 'b', 'l', 'r', 'tl', 'tr', 'bl', 'br', 's', 'e', 'ss', 'se', 'es', 'ee'])
const KEYWORD_SUFFIXES = new Set(['full', 'none'])
// 拼接以免本文件自匹配；左边界排除 prose 里的 backgrounded 等词。
const ROUNDED_TOKEN = new RegExp(['(?<![A-Za-z0-9_-])', 'rounded', '((?:-', '[a-z0-9]+', ')+)'].join(''))

/**
 * 复审修正：守卫针对真实类名，组件 prose 合法引用旧类名字面量不算使用
 * （与「排除 __tests__」同一原理——TurnCard 容器注释恢复原词「与旧
 * rounded-[8px] 相差 0.5px」即属此列）。
 * 剥注释改用 TypeScript 解析器（ts.createSourceFile 建语法树 + getChildren()
 * 遍历全部 token，收集每个 token 的前/后注释区间后剥除）：字符串、模板串、
 * 正则字面量、JSX 文本里的 `//` 与注释开始符不会被误当注释吞掉其后真实类名
 * （正则版会漏报，复核方三条注入探针已入库为下方自测）；未注释的字符串类名
 * 仍是真实使用，照抓。
 */
function stripComments(source: string): string {
  const sf = ts.createSourceFile('rounded-scale-guard-probe.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const text = sf.text
  const cuts: Array<{ pos: number; end: number }> = []
  const collect = (ranges: readonly ts.CommentRange[] | undefined): void => {
    for (const range of ranges ?? []) cuts.push({ pos: range.pos, end: range.end })
  }
  const visit = (node: ts.Node): void => {
    collect(ts.getLeadingCommentRanges(text, node.getFullStart()))
    collect(ts.getTrailingCommentRanges(text, node.getEnd()))
    for (const child of node.getChildren(sf)) visit(child)
  }
  visit(sf)
  let out = ''
  let cursor = 0
  let lastEnd = -1
  for (const { pos, end } of cuts.sort((a, b) => a.pos - b.pos)) {
    if (pos < lastEnd) continue
    const segment = text.slice(pos, end)
    // B3：带行内豁免标记的注释保留原文（标记行放行靠它；其余 prose 照剥）。
    out += text.slice(cursor, pos) + (segment.includes(EXEMPT_MARKER) ? ` ${segment} ` : ' ')
    cursor = end
    lastEnd = end
  }
  return out + text.slice(cursor)
}

function invalidRoundedTokens(content: string): string[] {
  const invalid: string[] = []
  for (const match of content.matchAll(new RegExp(ROUNDED_TOKEN.source, 'g'))) {
    const parts = match[1].slice(1).split('-')
    const onScale =
      (parts.length === 1 && (SCALE_WHITELIST.has(parts[0]) || KEYWORD_SUFFIXES.has(parts[0]))) ||
      (parts.length === 2 &&
        DIRECTION_PREFIXES.has(parts[0]) &&
        (SCALE_WHITELIST.has(parts[1]) || KEYWORD_SUFFIXES.has(parts[1])))
    if (!onScale) invalid.push(match[0])
  }
  return invalid
}

const WALK_DIRS = [
  // POO-452 B2 批内七棵树。
  'app-shell',
  'chat',
  'browser',
  'project-context',
  'right-sidebar',
  'info',
  'ui',
  // POO-453 B3 D7 扩建十二棵树。
  'circles',
  'project-skills',
  'project-prompts',
  'automations',
  'onboarding',
  'product-space',
  'messaging',
  'workspace',
  'support',
  'apisetup',
  'settings',
  'tab-browser',
].map(d => join(C, d))
const SINGLE_FILES = [
  join(C, 'projects/ProjectSettingsView.tsx'),
  join(RENDERER, 'pages/ChatPage.tsx'),
  // POO-453 B3 D7：P/settings/**、P/SkillInfoPage.tsx、App.tsx、utils/session.ts。
  ...walkSettingsPages(),
  join(RENDERER, 'pages/SkillInfoPage.tsx'),
  join(RENDERER, 'App.tsx'),
  join(RENDERER, 'utils/session.ts'),
]

function walkSettingsPages(): string[] {
  const dir = join(RENDERER, 'pages/settings')
  return readdirSync(dir)
    .filter(entry => /\.(ts|tsx)$/.test(entry))
    .map(entry => join(dir, entry))
}

/** 永久排除（相对 RENDERER；守卫规则本身，不属于任何单元的欠账）。 */
const PERMANENT_EXCLUSIONS = [
  // POO-452 B2。
  'components/chat/EmptyStateHint.tsx',
  // POO-453 B3 Q18 死代码（不改不删）。
  'components/tab-browser/AllAppsView.tsx',
  'components/tab-browser/ManageHomeAppsDialog.tsx',
  'components/tab-browser/OrganizationAppCard.tsx',
  'components/tab-browser/AppIcon.tsx',
  'components/settings/SettingsEditRow.tsx',
  'components/workspace/WorkspaceCreationScreen.tsx',
  'components/icons/ConnectionIcon.tsx',
]

/** 行内豁免标记（D1 唯一圆角豁免：应用图标 tile 13px 角，Q14-A）。同行生效。 */
const EXEMPT_MARKER = 'uio3-exempt'

/**
 * 豁免表（相对 RENDERER，随单元收缩；落地一个单元删一组）。
 * U0 落地时列全量待改文件（POO-453 B3 U1–U6）；U6 收口时表清空并恢复空断言。
 */
const EXEMPTED_FILES: string[] = [
  // --- U1 技能与自动化（POO-453 B3） ---
  'components/project-skills/ProjectSkillHistoryDrawer.tsx',
  'components/project-skills/ProjectSkillSubmitDialog.tsx',
  'components/project-skills/ProjectSkillDraftCard.tsx',
  'components/project-skills/ProjectSkillsEmptyState.tsx',
  'components/project-skills/ProjectSkillsListPanel.tsx',
  'components/project-skills/ProjectSkillDetailPage.tsx',
  'components/project-skills/ProjectSkillReviewPanel.tsx',
  'components/project-prompts/ProjectPromptReviewPanel.tsx',
  'components/project-prompts/ProjectPromptSubmitDialog.tsx',
  'components/project-prompts/ProjectPromptDraftCard.tsx',
  'components/project-prompts/ProjectPromptsPage.tsx',
  'components/automations/AutomationCard.tsx',
  'components/automations/AutomationInfoPage.tsx',
  'components/automations/AutomationsListPanel.tsx',
  'components/automations/AutomationAvatar.tsx',
  'components/automations/CronBuilder.tsx',
  // --- U2 圈子与企业 ---
  'components/circles/CircleDetailPage.tsx',
  'components/circles/CircleContentPanel.tsx',
  'components/circles/LeaveCircleDialog.tsx',
  'components/circles/CircleSupportPanel.tsx',
  'components/circles/CircleSkillSummary.tsx',
  'components/circles/CircleReturnPanel.tsx',
  'components/circles/CircleUpdatesPanel.tsx',
  'components/circles/MyCirclesPage.tsx',
  'components/circles/MemberCircleRow.tsx',
  'components/circles/CircleSubscriptionPanel.tsx',
  'components/messaging/MessagingPlatformIcon.tsx',
  'components/workspace/primitives.tsx',
  // --- U3 启动登录与空间 ---
  'components/onboarding/AdminLoginStep.tsx',
  'components/onboarding/ProviderSelectStep.tsx',
  'components/onboarding/APISetupStep.tsx',
  'components/onboarding/OnboardingWizard.tsx',
  'components/onboarding/BrowserLoginStep.tsx',
  'components/onboarding/AdminKickedStep.tsx',
  'components/apisetup/ApiKeyInput.tsx',
  'components/product-space/ProductSpaceErrorScreen.tsx',
  'components/product-space/ProductSpaceContractGate.tsx',
  'components/product-space/CreateProjectDialog.tsx',
  'components/product-space/ProductSpaceSwitchDialog.tsx',
  'components/product-space/ProductSpaceSwitcher.tsx',
  'components/product-space/ProductSpacePreparationScreen.tsx',
  'components/product-space/HomeSpaceContext.tsx',
  'components/product-space/ProductSpaceSelectScreen.tsx',
  'App.tsx',
  'utils/session.ts',
  // --- U4 设置收尾 ---
  'pages/settings/SettingsNavigator.tsx',
  // --- U5 首页遗留（b1 欠账；应用图标 tile 两处改后带行内豁免标记） ---
  'components/tab-browser/HomePage.tsx',
  'components/tab-browser/MemberAppCard.tsx',
  'components/tab-browser/HomeAppErrorToastDescription.tsx',
  // --- U6 全产品收口 ---
  'components/support/ReportProblemDialog.tsx',
]

/**
 * 提取文件内的任意值圆角违规（按行报 L 行号与类名）：
 * 剥注释后逐行匹配 PATTERN；带豁免标记的行放行（标记同行生效）。
 */
function arbitraryRoundedOffenders(content: string): string[] {
  const stripped = stripComments(content)
  const offenders: string[] = []
  stripped.split('\n').forEach((line, index) => {
    if (line.includes(EXEMPT_MARKER)) return
    for (const match of line.matchAll(new RegExp(PATTERN.source, 'g'))) {
      offenders.push(`L${index + 1}: ${match[0]}`)
    }
  })
  return offenders
}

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

describe('POO-453 B3 D7 — renderer 批内圆角全部在刻度上（rounded-[Npx] = 0，豁免表随单元收缩）', () => {
  it('扫描 B2 七棵树 + B3 十二棵树与单文件；不在豁免表的文件出现任意值圆角即失败', () => {
    const files = [...WALK_DIRS.flatMap(d => walk(d)), ...SINGLE_FILES]
    expect(files.length).toBeGreaterThan(300)

    const offenders: string[] = []
    for (const file of files) {
      const rel = relative(RENDERER, file)
      if (PERMANENT_EXCLUSIONS.includes(rel)) continue
      if (EXEMPTED_FILES.includes(rel)) continue
      offenders.push(...arbitraryRoundedOffenders(readFileSync(file, 'utf-8')).map(hit => `${rel}: ${hit}`))
    }
    expect(offenders).toEqual([])
  })

  it('豁免表与扫描现状一致（表内文件都确实还带任意值圆角，防止过期行残留）', () => {
    for (const rel of EXEMPTED_FILES) {
      const content = readFileSync(join(RENDERER, rel), 'utf-8')
      expect(
        arbitraryRoundedOffenders(content).length,
        `${rel} 已不带任意值圆角——从豁免表删掉这行`
      ).toBeGreaterThan(0)
    }
  })

  it('豁免表全量登记批内待改文件（U0–U5 非空；U6 收口清空后改回空断言）——B3 D7 审查修正②', () => {
    expect(EXEMPTED_FILES.length).toBeGreaterThan(0)
  })

  it('rounded- 后缀必须在刻度白名单内（方位+刻度组合；抓字母重复的无效类名）', () => {
    const files = [...WALK_DIRS.flatMap(d => walk(d)), ...SINGLE_FILES]
    const offenders: string[] = []
    for (const file of files) {
      const rel = relative(RENDERER, file)
      if (PERMANENT_EXCLUSIONS.includes(rel)) continue
      if (EXEMPTED_FILES.includes(rel)) continue
      const content = stripComments(readFileSync(file, 'utf-8'))
      offenders.push(...invalidRoundedTokens(content).map(token => `${rel}: ${token}`))
    }
    expect(offenders).toEqual([])
  })
})

describe('POO-452 B2 D7 复审加固 — stripComments 与刻度白名单自测（复核方探针入库）', () => {
  it('注入探针：字符串/模板/正则字面量内的注释符不吞其后真实类名（正则版会漏报）', () => {
    const probes: Array<[string, string]> = [
      // 探针 1：字符串内 `//` 之后同行的真实任意值类名。
      ['字符串内 // 后同行真实类名', "const s = 'a // b'; const c = 'rounded-[9px]'"],
      // 探针 2：glob 字符串 '**/*.tsx' 里的意外注释开始符，与真实块注释之间
      // （跨行）夹着的真实类名——正则版会从字符串内开始吞到块注释结束。
      ["'**/*.tsx' 内意外注释符与真实块注释之间夹真实类名", "const g = '**/*.tsx'\nconst c = 'rounded-[9px]'\n/* end */"],
      // 探针 3：正则字面量里的 `//` 之后同行的真实类名。
      ['正则字面量 // 之后同行真实类名', "const r = /\\/\\//; const c = 'rounded-[9px]'"],
    ]
    for (const [name, source] of probes) {
      expect(PATTERN.test(stripComments(source)), `${name}：解析器版必须仍命中`).toBe(true)
    }
  })

  it('合成用例入库：真实类名照抓，注释 prose（含 JSX 注释）忽略', () => {
    const caught: Array<[string, string]> = [
      ['真实任意值类名', `const c = cn('rounded-[8px]')`],
      ['URL 之后同行真实类名', `const u = 'https://example.com', c = 'rounded-[9px]'`],
      ['类名后跟行注释不影响', `const c = cn('rounded-[8px]') // 与旧 rounded-[9px] 类似`],
      ['类名前的块注释不影响', `/* header */ const c = cn('rounded-[8px]')`],
    ]
    const ignored: Array<[string, string]> = [
      ['块注释 prose（TurnCard 注释形态）', '/* POO-434: 与旧 rounded-[8px] 相差 0.5px */'],
      ['JSX 注释 prose', '{/* 与旧 rounded-[8px] 相差 0.5px */}'],
      ['行注释 prose', '// 旧写法 rounded-[8px] 已删'],
      ['URL + 行注释', `const u = 'https://example.com' // legacy rounded-[9px]`],
      ['除法 + 行注释', `x = a / b // rounded-[9px]`],
    ]
    for (const [name, source] of caught) {
      expect(PATTERN.test(stripComments(source)), `${name}：应命中`).toBe(true)
    }
    for (const [name, source] of ignored) {
      expect(PATTERN.test(stripComments(source)), `${name}：注释是文字引用，应忽略`).toBe(false)
    }
  })

  it('白名单自测：逻辑方位前缀 s/e/ss/se/es/ee 合法；字母重复与非刻度后缀仍被抓', () => {
    expect(
      invalidRoundedTokens('rounded-s-lg rounded-e-md rounded-ss-sm rounded-se-xl rounded-es-2xl rounded-ee-xs')
    ).toEqual([])
    expect(invalidRoundedTokens('rounded-tl-lg rounded-br-2xl rounded-full rounded-none rounded-b-none')).toEqual([])
    expect(
      invalidRoundedTokens('rounded-s-s-lg rounded-b-b-xl rounded-l-l-md rounded-t-t-2xl rounded-foo rounded-md-lg')
    ).toEqual(['rounded-s-s-lg', 'rounded-b-b-xl', 'rounded-l-l-md', 'rounded-t-t-2xl', 'rounded-foo', 'rounded-md-lg'])
  })

  it('行内豁免标记自测（B3 D1/D7）：标记同行放行，非同行与无标记照抓', () => {
    // 同行标记（应用图标 tile 形态）放行。
    expect(arbitraryRoundedOffenders(`const a = 'size-[42px] rounded-[13px]' // uio3-exempt: Q14-A 应用图标 tile 角是图标形状组成部分`)).toEqual([])
    expect(arbitraryRoundedOffenders(`const a = 'rounded-[13px]' /* uio3-exempt: Q14-A */`)).toEqual([])
    // 标记在上一行（非同行）不放行。
    expect(
      arbitraryRoundedOffenders(`// uio3-exempt: 上一行的标记不算\nconst a = 'rounded-[13px]'`).length
    ).toBe(1)
    // 无标记照抓；同行其他无标记类名一起报。
    expect(arbitraryRoundedOffenders(`const a = 'rounded-[13px]'`).length).toBe(1)
    expect(arbitraryRoundedOffenders(`const a = 'rounded-[13px] rounded-[9px]'`).length).toBe(2)
    // 注释里出现「uio3-exempt」字样但注释外的真实类名仍要放行判定基于同行——
    // 剥注释后标记保留，同行代码放行；下一行无标记照抓。
    expect(
      arbitraryRoundedOffenders(`const a = 'rounded-[13px]' /* uio3-exempt: x */\nconst b = 'rounded-[9px]'`).length
    ).toBe(1)
  })
})
