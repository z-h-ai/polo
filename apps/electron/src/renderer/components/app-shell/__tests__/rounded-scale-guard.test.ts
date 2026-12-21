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
 * U5 起批内全部清零——表为空且必须保持为空。
 */
const EXEMPTED_FILES: string[] = []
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
