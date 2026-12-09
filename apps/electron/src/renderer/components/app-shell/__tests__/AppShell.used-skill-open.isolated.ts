/**
 * POO-293 review P2-4: a turn's「已使用技能」click must resolve against the
 * AUTHORITATIVE project-skill list. The shell list can be stale (not yet
 * loaded / load failed / skill created elsewhere), so the open handler opens
 * the view, awaits refreshProjectSkills(), and selects only when the id is
 * IN the fresh list — otherwise the selection would fall back in the reducer
 * and be cleared by the reconcile effect, landing the click on the list
 * itself or its first row.
 *
 * A component-level test of AppShell is not practical here (the shell mounts
 * the whole renderer surface); the判定 is therefore extracted into the pure
 * `freshProjectSkillsContainId` and asserted directly, and the handler
 * WIRING (refresh → guard → select, no unconditional set) is pinned with the
 * same raw-source contract pattern as AppShell.frameless-top-inset.test.ts.
 * Module-load only — the @polo-ai/ui barrel (pdfjs ?url pipeline + Sentry)
 * is stubbed at the module edge like every other isolated harness.
 */
import { describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}
// Some renderer modules call window.electronAPI at MODULE LOAD (e.g.
// SessionFilesSection's getRuntimeEnvironment). AppShell's import graph must
// load for the pure helper, so any electronAPI surface answers with a
// no-op function here — nothing in this test invokes it.
;(window as unknown as Record<string, unknown>).electronAPI = new Proxy({}, {
  get: () => () => 'desktop',
})

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: 'data:application/javascript,',
}))
mock.module('@sentry/electron/renderer', () => new Proxy({}, {
  get: () => () => {},
}))
// ThemeContext reads Vite's import.meta.glob for theme JSON — unavailable
// under bun; AppShell only uses the useTheme hook.
mock.module('@/context/ThemeContext', () => ({
  ThemeProvider: ({ children }: { children?: React.ReactNode }) => children,
  useTheme: () => ({ theme: 'light', setTheme: () => {} }),
  useOptionalTheme: () => undefined,
}))

const { freshProjectSkillsContainId } = await import('../AppShell')
const appShellTsx = (await import('../AppShell.tsx?raw')).default

describe('freshProjectSkillsContainId (POO-293 review P2-4)', () => {
  it('true when the fresh list contains the id', () => {
    expect(freshProjectSkillsContainId([{ id: 'ps-1' }, { id: 'ps-2' }], 'ps-2')).toBe(true)
  })

  it('false when the fresh list does NOT contain the id — no selection', () => {
    expect(freshProjectSkillsContainId([{ id: 'ps-1' }, { id: 'ps-2' }], 'ghost-id')).toBe(false)
  })

  it('false on an empty fresh list (list not loaded / load failed)', () => {
    expect(freshProjectSkillsContainId([], 'ps-1')).toBe(false)
  })
})

describe('open-used-skill handler wiring (POO-293 review P2-4)', () => {
  const handlerBlock = appShellTsx
    .match(/const unsubOpenUsedSkill = subscribeOpenUsedSkill\(\(event\) => \{[\s\S]*?\n    \}\)/)?.[0] ?? ''

  it('the project branch refreshes BEFORE selecting and selects only inside the guard', () => {
    expect(handlerBlock).not.toBe('')
    // The refresh's fresh list feeds the guard; the id is captured from the
    // event so the async closure keeps the narrowed string.
    expect(handlerBlock).toContain('void refreshProjectSkills().then((fresh) => {')
    expect(handlerBlock).toContain('if (freshProjectSkillsContainId(fresh, skillId)) {')
    expect(handlerBlock).toContain('setSelectedProjectSkillId(skillId)')
    // Guard and select appear in that order, inside the .then callback.
    const guardIndex = handlerBlock.indexOf('freshProjectSkillsContainId(fresh, skillId)')
    const selectIndex = handlerBlock.indexOf('setSelectedProjectSkillId(skillId)')
    const refreshIndex = handlerBlock.indexOf('void refreshProjectSkills()')
    expect(refreshIndex).toBeGreaterThan(-1)
    expect(guardIndex).toBeGreaterThan(refreshIndex)
    expect(selectIndex).toBeGreaterThan(guardIndex)
  })

  it('the project branch no longer sets the selection unconditionally', () => {
    expect(handlerBlock).not.toContain('setSelectedProjectSkillId(event.skill.skillId)')
    // The unconditional set from before the fix must not survive anywhere in
    // the handler block. The only legitimate sets are the guarded skillId one
    // and the space branch's null clear.
    const unconditionalSet = handlerBlock.match(/setSelectedProjectSkillId\((?!(?:skillId|null)\))/)
    expect(unconditionalSet).toBeNull()
  })

  it('the space-skill branch is unchanged (slug selection, same view opens)', () => {
    expect(handlerBlock).toContain("setSelectedSpaceSkillSlug(event.skill.slug)")
    expect(handlerBlock).toContain('setSelectedProjectSkillId(null)')
  })

  it('the view opens and restores the overlay navigator regardless of branch', () => {
    expect(handlerBlock).toContain('setProjectSkillsViewOpen(true)')
    expect(handlerBlock).toContain('if (navigatorAsOverlay) handleRestoreSessionList()')
  })
})
