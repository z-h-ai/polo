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
 * 另有反向断言：`rounded-` 后缀必须在刻度白名单（xs/sm/md/lg/xl/2xl × 方位
 * 前缀 t/b/l/r/tl/tr/bl/br 与逻辑方位 s/e/ss/se/es/ee，配 full/none 关键字）
 * 内，抓字母重复的无效类名（复审修正新增，POO-452 B2）。
 * 守卫语义（复核裁决）：注释里的旧类名是文字引用不算使用——剥注释用
 * TypeScript 解析器取真实注释区间（字符串/模板串/正则字面量/JSX 文本内的
 * `//` 与注释符不吞真实类名，注入探针已入库为自测），prose 不再误报。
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
    out += text.slice(cursor, pos) + ' '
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
})
