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
 * 另有反向断言：`rounded-` 后缀必须在刻度白名单（xs/sm/md/lg/xl/2xl 及方位
 * 前缀组合）内，抓字母重复的无效类名（复审修正新增，POO-452 B2）。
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

/**
 * 复审修正反向断言：`rounded-` 后缀必须在刻度白名单内——刻度 xs/sm/md/lg/xl/2xl、
 * 方位前缀 t/b/l/r/tl/tr/bl/br 配刻度或 full/none 关键字；`[...]` 任意值
 * 形态由上面的 PATTERN 守卫。字母重复的无效类名（如 rounded-b-b-xl / rounded-l-l-md，
 * Tailwind 不生成 CSS、角上等于没圆角）在这里被抓住。
 */
const SCALE_WHITELIST = new Set(['xs', 'sm', 'md', 'lg', 'xl', '2xl'])
const DIRECTION_PREFIXES = new Set(['t', 'b', 'l', 'r', 'tl', 'tr', 'bl', 'br'])
const KEYWORD_SUFFIXES = new Set(['full', 'none'])
// 拼接以免本文件自匹配；左边界排除 prose 里的 backgrounded 等词。
const ROUNDED_TOKEN = new RegExp(['(?<![A-Za-z0-9_-])', 'rounded', '((?:-', '[a-z0-9]+', ')+)'].join(''))

/**
 * 复审修正：守卫针对真实类名，组件 prose 合法引用旧类名字面量不算使用
 * （与「排除 __tests__」同一原理）。剥离块注释（含 JSX 注释）与行注释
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
      const content = stripComments(readFileSync(file, 'utf-8'))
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

  it('豁免表保持为空（U5 起批内全清零；新欠账应改回刻度类而不是加行）——与 ui 侧同款', () => {
    expect(EXEMPTED_FILES).toEqual([])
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
