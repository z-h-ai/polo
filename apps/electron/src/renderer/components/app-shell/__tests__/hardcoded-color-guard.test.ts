/**
 * POO-452 B2 (D4) — LeftSidebar 头像与 SendToWorkspaceDialog 无写死色源码契约。
 * POO-453 B3 (D7, 审查修正③) — 扩建为通用扫描：同批目录出现调色板色类或
 * `warning` 令牌即失败，行内豁免标记放行。
 *
 * 安静纸面 Q7-B：派生色跟主题强调色走，全产品不写死颜色（Spec §7）；终批
 * 「全产品无写死色＋自动检查」须在本批成立（Spec §7 第 3 批）。
 * - LeftSidebar 用户头像：紫色渐变（linear-gradient(135deg,var(--accent),…)
 *   + 写死 oklch 底子 + text-white）改为 bg-accent text-accent-foreground；
 * - SendToWorkspaceDialog 发送进度描边：#8B5CF6 品牌紫改为 var(--accent)，
 *   紫色光晕（drop-shadow 双层）去除。
 *
 * B3 通用扫描（D3 语义色映射 + D4-3 warning 假令牌）：
 * - 色相清单：amber / yellow / orange / emerald / green / red / blue / sky 的
 *   Tailwind 调色板类（`text-amber-600`、`bg-red-500/20`、`hover:border-sky-300`…）；
 *   POO-453 复审补强：清单扩到 violet / purple / indigo / teal / cyan（旧品牌
 *   紫 #8B5CF6 即 violet 系）；
 * - `warning` 假令牌：`bg-warning` / `text-warning` / `border-warning` /
 *   `ring-warning` 无令牌、dist CSS 不生成（D4-3 呈现类缺陷），一律改 info 家族；
 * - `white` / `black`（46 处）本批不计，记遗留（审查修正③）；
 * - 遗留登记（POO-453 复审）：hex 字面量与内联 style 颜色不在本扫描内——
 *   成本高（颜色语义需逐处人工判品牌/图片兜底），本批只登记不实现；现批内
 *   已知 hex 均带 uio3-exempt 品牌豁免（MessagingPlatformIcon / project-visuals）。
 *   后续批次如做，需带逐处豁免清单再上。
 *
 * 行内豁免标记：违规类名同行带 `uio3-exempt: <原因>` 注释即放行（D3 永久豁免：
 * 品牌色 MessagingPlatformIcon / SessionItem、应用图标兜底底 project-visuals、
 * 搜索高亮黄 SessionItem / utils/session.ts）。
 *
 * 扫描范围（B2 七棵树 + B3 D7 十二棵树 + 单文件）：与 rounded-scale-guard 同款，
 * 另含 components/ResetConfirmationDialog.tsx（§4 改动表）。POO-453 复审补强：
 * 扫描面扩 projects / files / markdown / preview / app-menu / icons 六棵树与
 * components 根文件（含 settings-page-boundary.tsx）。
 *
 * 永久排除（Q18 死代码不改不删，Plan D7）：AllAppsView / ManageHomeAppsDialog /
 * OrganizationAppCard / AppIcon / SettingsEditRow / WorkspaceCreationScreen
 * + `__tests__` 自身。（POO-453 复审：ConnectionIcon 从本表移出——icons/ 已入
 * 扫描面，该文件不含调色板类，空条目失去意义。）
 *
 * 豁免表随单元收缩：U0 落地时列全量待改文件（U1–U6 各组）；对应单元落地时
 * 删除对应行；U6 收口时表清空并恢复空断言。
 *
 * 另有 `--on-accent` 调用点零出现断言（审查修正①：限 renderer，排除
 * lib/client-workbench-style.ts:37 的继承声明；packages/ui Checkbox.tsx:21
 * 不改登记遗留，不在 renderer 扫描内）：残余调用点列 ON_ACCENT_RESIDUAL，
 * U6 清空后该表必须为空。
 *
 * 自身用字符串片段拼出模式，不匹配本文件。
 * 运行：`bun test --isolate ./apps/electron/src/renderer/components/app-shell/__tests__/hardcoded-color-guard.test.ts`
 */

import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'

const RENDERER = join(import.meta.dir, '../../..')
const C = join(RENDERER, 'components')

// --- b2 两文件契约（保留原文，钉住清理后不回潮） ------------------------------

const APP_SHELL = join(import.meta.dir, '..')

const leftSidebar = readFileSync(join(APP_SHELL, 'LeftSidebar.tsx'), 'utf-8')
const sendDialog = readFileSync(join(APP_SHELL, 'SendToWorkspaceDialog.tsx'), 'utf-8')

describe('POO-452 B2 D4 — 头像与发送进度描边跟主题强调色（无写死色）', () => {
  it('LeftSidebar 头像不再用紫色渐变 + 写死 oklch 底子 + text-white', () => {
    expect(leftSidebar.includes('linear-gradient(135deg,var(--accent)')).toBe(false)
    expect(leftSidebar.includes('oklch(0.50_0.18_290)')).toBe(false)
    expect(leftSidebar.includes('bg-accent text-accent-foreground')).toBe(true)
  })

  it('SendToWorkspaceDialog 进度描边不再写死 #8B5CF6，无光晕 drop-shadow', () => {
    expect(sendDialog.includes('#8B5CF6')).toBe(false)
    expect(sendDialog.includes('139,92,246')).toBe(false)
    expect(sendDialog.includes('drop-shadow(')).toBe(false)
    expect(sendDialog.includes('var(--accent)')).toBe(true)
  })
})

// --- B3 通用扫描 -------------------------------------------------------------

// 拼接以免本文件自匹配。透明度后缀 /30、/15 合法（D3：透明度沿用原值）。
// POO-453 复审补强：色相清单补 violet / purple / indigo / teal / cyan——
// 被替换掉的旧品牌紫 #8B5CF6 正是 violet 系，换汤不换药的调色板类一并抓。
const HUE = '(?:amber|yellow|orange|emerald|green|red|blue|sky|violet|purple|indigo|teal|cyan)'
const PALETTE_PATTERN = new RegExp(
  [
    '(?<![A-Za-z0-9_-])',
    '(?:text|bg|border|ring|fill|stroke|from|to|via|decoration|divide|outline|caret)-',
    HUE,
    '-\\d{2,3}(?:/\\d{1,3})?',
  ].join(''),
  'g'
)
const WARNING_PATTERN = /(?<![A-Za-z0-9_-])(?:text|bg|border|ring)-warning(?:\/\d{1,3})?/g
const EXEMPT_MARKER = 'uio3-exempt'

/**
 * 剥注释但保留带豁免标记的注释原文（标记同行放行靠它；其余 prose 照剥）。
 * POO-453 复审收紧：标记只在注释区间内识别——代码区（字符串字面量 / JSX
 * 属性值 / JSX 文本）里的「uio3-exempt」字样剥除，不触发放行（语义：标记
 * 必须写成注释才生效）。被剥的注释按原行数补换行，多行块注释不再让后续
 * 违规的 L 行号偏小。
 */
function stripCommentsKeepMarker(source: string): string {
  const sf = ts.createSourceFile('hardcoded-color-guard-probe.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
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
  // 末尾补一个空哨兵切点：最后一条注释之后的代码段（以及无注释文件的全文）
  // 也要走同一套剥标记逻辑。
  const orderedCuts = [...cuts.sort((a, b) => a.pos - b.pos), { pos: text.length, end: text.length }]
  for (const { pos, end } of orderedCuts) {
    if (pos < lastEnd) continue
    const segment = text.slice(pos, end)
    out += text.slice(cursor, pos).split(EXEMPT_MARKER).join('')
      + (segment.includes(EXEMPT_MARKER) ? ` ${segment} ` : '\n'.repeat((segment.match(/\n/g) ?? []).length))
    cursor = end
    lastEnd = end
  }
  return out
}

/** 逐行提取调色板色与 warning 违规（剥注释防 prose 误报；标记同行放行）。 */
function colorOffenders(content: string): string[] {
  const stripped = stripCommentsKeepMarker(content)
  const offenders: string[] = []
  stripped.split('\n').forEach((line, index) => {
    if (line.includes(EXEMPT_MARKER)) return
    for (const match of line.matchAll(PALETTE_PATTERN)) offenders.push(`L${index + 1}: ${match[0]}`)
    for (const match of line.matchAll(WARNING_PATTERN)) offenders.push(`L${index + 1}: ${match[0]}`)
  })
  return offenders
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
  // POO-453 复审补强六棵树。
  'projects',
  'files',
  'markdown',
  'preview',
  'app-menu',
  'icons',
].map(d => join(C, d))

function walkSettingsPages(): string[] {
  const dir = join(RENDERER, 'pages/settings')
  return readdirSync(dir)
    .filter(entry => /\.(ts|tsx)$/.test(entry))
    .map(entry => join(dir, entry))
}

/** components 根文件（POO-453 复审补强：不在任何树里的散件一并入扫描面）。 */
function walkComponentsRoot(): string[] {
  return readdirSync(C)
    .filter(entry => /\.(ts|tsx)$/.test(entry))
    .map(entry => join(C, entry))
}

const SINGLE_FILES = [
  join(RENDERER, 'App.tsx'),
  join(RENDERER, 'utils/session.ts'),
  join(RENDERER, 'pages/SkillInfoPage.tsx'),
  // §4 改动表散件 + components 根文件（walkComponentsRoot 覆盖
  // ResetConfirmationDialog.tsx，不再单列）。
  ...walkComponentsRoot(),
  ...walkSettingsPages(),
]

/** 永久排除（相对 RENDERER；Q18 死代码不改不删，Plan D7）。
 * POO-453 复审：ConnectionIcon 条目清理——icons/ 已入扫描面且该文件无调色板类。 */
const PERMANENT_EXCLUSIONS = [
  'components/tab-browser/AllAppsView.tsx',
  'components/tab-browser/ManageHomeAppsDialog.tsx',
  'components/tab-browser/OrganizationAppCard.tsx',
  'components/tab-browser/AppIcon.tsx',
  'components/settings/SettingsEditRow.tsx',
  'components/workspace/WorkspaceCreationScreen.tsx',
]

/**
 * 豁免表（相对 RENDERER，随单元收缩；落地一个单元删一组）。
 * U0 落地时列全量待改文件（POO-453 B3 U1–U6）；U6 收口时表清空并恢复空断言。
 */
const EXEMPTED_FILES: string[] = [
  // --- （U1 已落地清空） ---
  // --- （U2 已落地清空） ---
  // MessagingPlatformIcon 的品牌色是 hex 字面量（#229ED9 等），不属调色板类，
  // 不在本表；U2 改该文件时按 D3 加行内豁免标记（品牌色永久豁免）。
  // --- （U3 已落地清空） ---
  // --- （U4 已落地清空） ---
  // --- （U6 已落地，表清空） ---
]

/**
 * `--on-accent` 残余调用点（审查修正①：限 renderer，排除
 * lib/client-workbench-style.ts:37 继承声明）：U6 改 text-accent-foreground 后
 * 清空本表并恢复零出现断言。
 */
const ON_ACCENT_RESIDUAL: string[] = []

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

const SCANNED_FILES = [...WALK_DIRS.flatMap(d => walk(d)), ...SINGLE_FILES]

describe('POO-453 B3 D7 — 同批目录调色板色与 warning 令牌为 0（豁免表随单元收缩）', () => {
  it('扫描 B2 七棵树 + B3 十二棵树与单文件；不在豁免表的文件出现调色板色或 warning 即失败', () => {
    expect(SCANNED_FILES.length).toBeGreaterThan(300)

    const offenders: string[] = []
    for (const file of SCANNED_FILES) {
      const rel = relative(RENDERER, file)
      if (PERMANENT_EXCLUSIONS.includes(rel)) continue
      if (EXEMPTED_FILES.includes(rel)) continue
      offenders.push(...colorOffenders(readFileSync(file, 'utf-8')).map(hit => `${rel}: ${hit}`))
    }
    expect(offenders).toEqual([])
  })

  it('豁免表与扫描现状一致（表内文件都确实还有待改违规，防止过期行残留）', () => {
    for (const rel of EXEMPTED_FILES) {
      expect(
        colorOffenders(readFileSync(join(RENDERER, rel), 'utf-8')).length,
        `${rel} 已不带待改调色板色/warning——从豁免表删掉这行`
      ).toBeGreaterThan(0)
    }
  })

  it('豁免表保持为空（U6 起批内全清零；残留应改语义令牌而不是加行）', () => {
    expect(EXEMPTED_FILES).toEqual([])
  })

  it('warning 假令牌在非豁免批内文件为 0（D4-3：无令牌、dist CSS 不生成；U6 后全量为 0）', () => {
    const offenders: string[] = []
    for (const file of SCANNED_FILES) {
      const rel = relative(RENDERER, file)
      if (PERMANENT_EXCLUSIONS.includes(rel)) continue
      if (EXEMPTED_FILES.includes(rel)) continue
      const stripped = stripCommentsKeepMarker(readFileSync(file, 'utf-8'))
      stripped.split('\n').forEach((line, index) => {
        if (line.includes(EXEMPT_MARKER)) return
        for (const match of line.matchAll(WARNING_PATTERN)) offenders.push(`${rel}: L${index + 1}: ${match[0]}`)
      })
    }
    expect(offenders).toEqual([])
  })

  it('renderer 内 --on-accent 调用点为 0（审查修正①；排除 lib/client-workbench-style.ts 继承声明；U6 起绝对断言）', () => {
    // 排除文件钉住：lib/client-workbench-style.ts:37 是令牌继承声明，不是调用点。
    expect(readFileSync(join(RENDERER, 'lib/client-workbench-style.ts'), 'utf-8').includes("'--on-accent'")).toBe(true)
    for (const rel of ON_ACCENT_RESIDUAL) {
      expect(
        readFileSync(join(RENDERER, rel), 'utf-8').includes('--on-accent'),
        `${rel} 已改 text-accent-foreground——从 ON_ACCENT_RESIDUAL 删掉这行`
      ).toBe(true)
    }
    const offenders: string[] = []
    for (const file of SCANNED_FILES) {
      const rel = relative(RENDERER, file)
      if (ON_ACCENT_RESIDUAL.includes(rel)) continue
      if (readFileSync(file, 'utf-8').includes('--on-accent')) offenders.push(rel)
    }
    expect(offenders).toEqual([])
  })
})

describe('POO-453 B3 D7 自测 — 色相清单、warning 模式与行内豁免标记', () => {
  it('色相与透明度组合照抓；非调色板类名不误报', () => {
    const caught: Array<[string, string, number]> = [
      ['text 深浅成对（两处都抓）', `const a = 'text-amber-600 dark:text-amber-400'`, 2],
      ['bg 带透明度', `const a = 'bg-emerald-500/15'`, 1],
      ['hover 前缀', `const a = 'hover:border-red-300'`, 1],
      ['sky 系', `const a = 'bg-sky-100'`, 1],
      ['warning 底', `const a = 'bg-warning'`, 1],
      ['warning 文字带透明度', `const a = 'text-warning/80'`, 1],
      // POO-453 复审补强色相：violet / purple / indigo / teal / cyan。
      ['violet 系（旧品牌紫 #8B5CF6 的调色板形态）', `const a = 'bg-violet-500'`, 1],
      ['purple 系', `const a = 'text-purple-700'`, 1],
      ['indigo 渐变（OrganizationAppCard 死代码形态）', `const a = 'from-indigo-600'`, 1],
      ['teal 系', `const a = 'border-teal-300'`, 1],
      ['cyan 系', `const a = 'to-cyan-600'`, 1],
    ]
    for (const [name, source, expected] of caught) {
      expect(colorOffenders(source).length, `${name}：应命中`).toBe(expected)
    }
    const ignored: Array<[string, string]> = [
      ['语义令牌不在清单', `const a = 'text-info-text bg-success/15 border-destructive'`],
      ['info/success 家族', `const a = 'bg-info/10 text-info border-info/30'`],
      ['accent 派生', `const a = 'bg-accent text-accent-foreground'`],
      ['非色相词', `const a = 'border-border rounded-lg'`],
    ]
    for (const [name, source] of ignored) {
      expect(colorOffenders(source).length, `${name}：不应命中`).toBe(0)
    }
  })

  it('行内豁免标记：标记同行放行，非同行与无标记照抓；注释 prose 不误报', () => {
    expect(colorOffenders(`const a = 'bg-amber-500/10' // uio3-exempt: 品牌色`)).toEqual([])
    expect(colorOffenders(`const a = 'bg-amber-500/10' /* uio3-exempt: 搜索高亮黄 */`)).toEqual([])
    expect(colorOffenders(`// uio3-exempt: 上一行的标记不算\nconst a = 'bg-amber-500/10'`).length).toBe(1)
    expect(colorOffenders(`const a = 'bg-amber-500/10'`).length).toBe(1)
    // prose 注释提及旧色名不算使用（剥注释）。
    expect(colorOffenders(`/* 旧写法 bg-red-500 已改 destructive */ const a = 'bg-destructive/10'`).length).toBe(0)
    // 同行两个违规只放行带标记的。
    expect(colorOffenders(`const a = 'bg-amber-500/10 text-amber-700'`)).toEqual([
      expect.stringContaining('bg-amber-500/10'),
      expect.stringContaining('text-amber-700'),
    ])
    expect(colorOffenders(`const a = 'bg-amber-500/10 text-amber-700' // uio3-exempt: 品牌组合`)).toEqual([])
  })

  it('行内豁免标记收紧（POO-453 复审）：标记必须写成注释——代码区字样不触发放行', () => {
    // className 字符串里的标记字样不放行。
    expect(colorOffenders(`const a = 'bg-amber-500/10 uio3-exempt'`).length).toBe(1)
    // data 属性值里的标记字样不放行。
    expect(
      colorOffenders(`const el = <div data-x="uio3-exempt" className="bg-amber-500/10" />`).length
    ).toBe(1)
    // JSX 文本（界面文案）里的标记字样不放行。
    expect(
      colorOffenders(`const el = <div className="bg-amber-500/10">uio3-exempt</div>`).length
    ).toBe(1)
    // 对照：同样的违规，标记写成同行注释即放行（收紧不误伤既有豁免）。
    expect(colorOffenders(`const a = 'bg-amber-500/10' /* uio3-exempt: 品牌色 */`)).toEqual([])
    // 行号保真：多行块注释剥除后，后续违规的 L 行号不偏小。
    expect(
      colorOffenders(`const a = 1\n/* 头两行\n   注释占两行 */\nconst b = 'bg-amber-500/10'`)
    ).toEqual(['L4: bg-amber-500/10'])
  })
})
