/**
 * POO-452 B2 (D4) — LeftSidebar 头像与 SendToWorkspaceDialog 无写死色源码契约。
 *
 * 安静纸面 Q7-B：派生色跟主题强调色走，全产品不写死颜色（Spec §7）。
 * - LeftSidebar 用户头像：紫色渐变（linear-gradient(135deg,var(--accent),…)
 *   + 写死 oklch 底子 + text-white）改为 bg-accent text-accent-foreground；
 * - SendToWorkspaceDialog 发送进度描边：#8B5CF6 品牌紫改为 var(--accent)，
 *   紫色光晕（drop-shadow 双层）去除。
 *
 * 本测试钉住「清理后不回潮」：出现写死紫/渐变头像/光晕滤镜即失败。
 * 运行：`bun test --isolate ./apps/electron/src/renderer/components/app-shell/__tests__/hardcoded-color-guard.test.ts`
 */

import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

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
