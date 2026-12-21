/**
 * POO-452 B2 (D7) — 圆角刻度守卫（packages/ui 侧）。
 *
 * 本批范围内不得再出现任意值圆角 `rounded[-<side>]-[<数字>px]`：全部收敛到
 * Tailwind 刻度类（15px 根字号下 xs=1.875 / sm=3.75 / md=5.625 / lg=7.5 /
 * xl=11.25 / 2xl=15，见 Plan D1 映射表）。`rounded-full`、`rounded-[inherit]`
 * 与非数字任意值不在守卫范围。
 *
 * 扫描范围（Plan §4 第 2 批 packages/ui 部分）：chat / markdown / code-viewer /
 * office / overlay 五棵树 + ui/ 下本批点名的 8 个文件 + tooltip.tsx。
 * annotations/ 与 lazy/ 不在本批范围（不在扫描内）。
 *
 * 豁免表：packages/ui 侧在 U1 即已清零，表为空且必须保持为空；发现新的
 * 任意值圆角时应改为刻度类而不是加豁免。
 *
 * 另有反向断言：`rounded-` 后缀必须在刻度白名单（xs/sm/md/lg/xl/2xl 及方位
 * 前缀组合）内，抓字母重复的无效类名（复审修正新增，POO-452 B2）。
 *
 * 自身用字符串片段拼出模式，不匹配本文件。
 * 运行：`bun test --isolate ./packages/ui/src/components/chat/__tests__/rounded-scale-guard.test.ts`
 */

import { describe, it, expect } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const UI_COMPONENTS = join(import.meta.dir, '../..')

// 拼接以免本文件自匹配。
const PATTERN = new RegExp(['rounded', '(-[a-z]+)?-', '\\[', '\\d+', 'px', '\\]'].join(''))

/**
 * 复审修正反向断言：`rounded-` 后缀必须在刻度白名单内——刻度 xs/sm/md/lg/xl/2xl、
 * 方位前缀 t/b/l/r/tl/tr/bl/br 配刻度或 full/none 关键字；`[...]` 任意值
 * 形态由上面的 PATTERN 守卫。字母重复的无效类名（如 rounded-l-l-md / rounded-t-t-2xl，
 * Tailwind 不生成 CSS、角上等于没圆角）在这里被抓住。
 */
const SCALE_WHITELIST = new Set(['xs', 'sm', 'md', 'lg', 'xl', '2xl'])
const DIRECTION_PREFIXES = new Set(['t', 'b', 'l', 'r', 'tl', 'tr', 'bl', 'br'])
const KEYWORD_SUFFIXES = new Set(['full', 'none'])
// 拼接以免本文件自匹配；左边界排除 prose 里的 backgrounded 等词。
const ROUNDED_TOKEN = new RegExp(['(?<![A-Za-z0-9_-])', 'rounded', '((?:-', '[a-z0-9]+', ')+)'].join(''))

/**
 * 复审修正：守卫针对真实类名，组件 prose 合法引用旧类名字面量不算使用
 * （与「排除 __tests__」同一原理——TurnCard 容器注释恢复原词「与旧
 * rounded-[8px] 相差 0.5px」即属此列）。剥离块注释（含 JSX 注释）与行注释
 * （排除 https: 协议）后再匹配；未注释的字符串类名仍是真实使用，照抓。
 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:/])\/\/[^\n]*/g, '$1')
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

const WALK_DIRS = ['chat', 'markdown', 'code-viewer', 'office', 'overlay'].map(d =>
  join(UI_COMPONENTS, d)
)
const SINGLE_FILES = [
  'ui/BrowserControls.tsx',
  'ui/BrowserEmptyStateCard.tsx',
  'ui/Checkbox.tsx',
  'ui/FilterableSelectPopover.tsx',
  'ui/IslandFollowUpContentView.tsx',
  'ui/PreviewHeader.tsx',
  'ui/SimpleDropdown.tsx',
  'ui/StyledDropdown.tsx',
  'tooltip.tsx',
].map(f => join(UI_COMPONENTS, f))

/** 逐单元收缩的豁免表：本侧 U1 已清零，保持为空。 */
const EXEMPTED_FILES: string[] = []

function walk(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const stat = statSync(full)
    if (stat.isDirectory()) {
      // 守卫排除 __tests__ 自身：契约测试断言里合法引用旧类名字面量
      // （如 TurnCard.quiet-paper-face 的 `rounded-[8px]` 反向断言）。
      if (entry === '__tests__') continue
      walk(full, acc)
    } else if (/\.(ts|tsx)$/.test(entry)) {
      acc.push(full)
    }
  }
  return acc
}

describe('POO-452 B2 D7 — packages/ui 批内圆角全部在刻度上（rounded-[Npx] = 0）', () => {
  it('扫描 chat/markdown/code-viewer/office/overlay 与本批点名 ui 文件，任意值圆角为 0', () => {
    const files = [...WALK_DIRS.flatMap(d => walk(d)), ...SINGLE_FILES]
    expect(files.length).toBeGreaterThan(50)

    const offenders: string[] = []
    for (const file of files) {
      const rel = relative(UI_COMPONENTS, file)
      if (EXEMPTED_FILES.includes(rel)) continue
      const content = stripComments(readFileSync(file, 'utf-8'))
      if (PATTERN.test(content)) offenders.push(rel)
    }
    expect(offenders).toEqual([])
  })

  it('豁免表保持为空（packages/ui 侧 U1 起已清零；新豁免需改回刻度类而不是加行）', () => {
    expect(EXEMPTED_FILES).toEqual([])
  })

  it('rounded- 后缀必须在刻度白名单内（方位+刻度组合；抓字母重复的无效类名）', () => {
    const files = [...WALK_DIRS.flatMap(d => walk(d)), ...SINGLE_FILES]
    const offenders: string[] = []
    for (const file of files) {
      const rel = relative(UI_COMPONENTS, file)
      if (EXEMPTED_FILES.includes(rel)) continue
      const content = stripComments(readFileSync(file, 'utf-8'))
      offenders.push(...invalidRoundedTokens(content).map(token => `${rel}: ${token}`))
    }
    expect(offenders).toEqual([])
  })
})
