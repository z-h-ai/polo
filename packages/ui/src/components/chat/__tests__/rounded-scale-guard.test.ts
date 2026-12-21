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
 * 自身用字符串片段拼出模式，不匹配本文件。
 * 运行：`bun test --isolate ./packages/ui/src/components/chat/__tests__/rounded-scale-guard.test.ts`
 */

import { describe, it, expect } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const UI_COMPONENTS = join(import.meta.dir, '../..')

// 拼接以免本文件自匹配。
const PATTERN = new RegExp(['rounded', '(-[a-z]+)?-', '\\[', '\\d+', 'px', '\\]'].join(''))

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
      const content = readFileSync(file, 'utf-8')
      if (PATTERN.test(content)) offenders.push(rel)
    }
    expect(offenders).toEqual([])
  })

  it('豁免表保持为空（packages/ui 侧 U1 起已清零；新豁免需改回刻度类而不是加行）', () => {
    expect(EXEMPTED_FILES).toEqual([])
  })
})
