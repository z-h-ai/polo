import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'bun:test'
import { isProjectPromptsDirectoryReady } from '../project-prompts-utils'

/**
 * POO-453 复审（BUG-048 闭环）— the desktop 'empty' overlay face's three
 * states as a PURE unit (no DOM mount), same discipline as the Esc-layering
 * resolvers. The face (还没有常用提示词 + 新建) must only render for a
 * directory that actually LOADED clean:
 *
 * - 加载失败 (loadFailed, retry face in the navigator)  → the face would
 *   contradict the list's 不可用+重试 — gated off;
 * - 加载中 (first paint, in-flight, idle `loadedAt: 0`) → the face would
 *   flash on every non-empty project's first open — gated off;
 * - 真空 (loaded clean, zero prompts)                    → the face renders.
 *
 * `loadFailed` alone cannot distinguish "never loaded" from "loaded clean"
 * (both answer false on the idle state), so the gate needs `loadedAt` too —
 * that pairing IS the regression this pins.
 */

describe('isProjectPromptsDirectoryReady (POO-453 复审 BUG-048 三态)', () => {
  it('加载失败 → false（列表已是 不可用+重试，空态脸不得唱反调）', () => {
    expect(isProjectPromptsDirectoryReady({ loadFailed: true, loadedAt: 0 })).toBe(false)
    // A failed refresh after a previously good load keeps the old loadedAt —
    // still gated off while the failure stands.
    expect(isProjectPromptsDirectoryReady({ loadFailed: true, loadedAt: 1_700_000_000_000 })).toBe(false)
  })

  it('加载中（首帧 idle，loadedAt=0 且无错误）→ false（非空项目首开不得闪现空态脸）', () => {
    expect(isProjectPromptsDirectoryReady({ loadFailed: false, loadedAt: 0 })).toBe(false)
  })

  it('真空（加载成功、0 条）→ true（空态脸如实渲染）', () => {
    expect(isProjectPromptsDirectoryReady({ loadFailed: false, loadedAt: 1_700_000_000_000 })).toBe(true)
  })

  it('非空且加载成功 → true（门控不得误伤正常目录）', () => {
    // The gate reads only the load health pair — list content is not part of
    // the decision (the 'empty' overlay state itself already implies an empty
    // selection surface).
    expect(isProjectPromptsDirectoryReady({ loadFailed: false, loadedAt: 1 })).toBe(true)
  })
})

describe('empty-face gate wiring (scoped raw-source, POO-293 P3 discipline)', () => {
  it('the shell renders ProjectPromptsEmptyState ONLY behind the ready gate, and the gate inputs are reactive deps', () => {
    // The one deliberate exception to this file's behavior-only rule: the
    // gate lives in AppShell's content-overlay render, which the pure reducer
    // cannot observe. Deleting the gate (or its deps) must turn this red.
    const source = readFileSync(new URL('../../app-shell/AppShell.tsx', import.meta.url), 'utf8')
    const emptyBranch = source.slice(
      source.indexOf('if (!isProjectPromptsDirectoryReady({'),
      source.indexOf('<ProjectPromptsEmptyState')
    )
    expect(emptyBranch).toContain('loadFailed: projectPromptsDirectory.loadFailed')
    expect(emptyBranch).toContain('loadedAt: projectPromptsDirectory.loadedAt')
    expect(emptyBranch).toContain('return null')
    // The overlay memo must re-render when the health pair changes.
    const deps = source.slice(
      source.indexOf('projectPromptsDirectory.prompts,\n    projectPromptsDirectory.loadFailed'),
      source.indexOf('handleProjectPromptsCloseView,\n    refreshProjectPrompts,\n    refreshProjectPromptProposals,\n  ])')
    )
    expect(deps).toContain('projectPromptsDirectory.loadFailed')
    expect(deps).toContain('projectPromptsDirectory.loadedAt')
  })
})
