import { describe, expect, it } from 'bun:test'

// POO-503 (审查 A8): 「立即运行」/「重跑这一次」 toast discipline. The RPC
// contract can answer accepted:true WITH a reason — a run that was accepted
// but never started (e.g. the queued run's claim was rejected, a pre-run
// failure that keeps the settled promise). The host must speak that reason
// as a WARNING, never the success 「运行已开始」. accepted:false keeps the
// existing failure toast (unchanged face).
//
// Source-scan on AppShell (same precedent as
// AppShell.legacy-automations-retired.isolated.ts): the two handlers live in
// the shell component and are not drivable without the full app tree.

const appShellTsx = (await import('../AppShell.tsx?raw')).default

describe('POO-503 A8: project-automation run-now toast discipline', () => {
  it('both run-now handlers warn (not success) when an accepted outcome carries a reason', () => {
    expect(appShellTsx).toContain('handleProjectAutomationRunNow')
    expect(appShellTsx).toContain('handleProjectAutomationRerunRecord')
    // The warning branch exists in BOTH handlers.
    const warns = appShellTsx.match(/toast\.warning\(outcome\.reason\)/g) ?? []
    expect(warns.length).toBe(2)
    // The old shape — a BARE success toast on accepted — is gone: success
    // may only fire after the accepted+reason warning branch already
    // matched (else-if), for a run that actually started.
    const bareSuccess = appShellTsx.match(/(?<!else )if \(outcome\.accepted\) \{\s*\n\s*toast\.success/g) ?? []
    expect(bareSuccess).toHaveLength(0)
  })

  it('the failure face (accepted:false) keeps its existing keys', () => {
    expect(appShellTsx).toContain("t('projectAutomations.toast.runRejected')")
    expect(appShellTsx).toContain("t('projectAutomations.toast.runStarted')")
    expect(appShellTsx).toContain("t('projectAutomations.toast.rerunStarted')")
  })
})
