import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { PcAssetDto } from '@polo-ai/shared/protocol'
import { fileURLToPath } from 'node:url'

/**
 * FIX3 复查批六 — AssetRow's row-entry semantics in isolation:
 *
 * - P1-2: the name button's row-spanning ::after must NOT re-enable hit
 *   testing (`after:pointer-events-auto` is gone) — a borrow-degraded list's
 *   `pointer-events:none` must reach the pseudo-element by inheritance, and
 *   the row itself carries `aria-busy`/`data-degraded` with the click
 *   handler standing down (happy-dom has no hit-testing, so the class and
 *   logic assertions are the headless-runnable probe).
 * - P2-8: a KEYBOARD activation (click with `detail === 0`) passes straight
 *   through the drag guards.
 * - P2-9: the activation highlight keeps its own property so it coexists
 *   with the 「参考了」 info outline (the two used to fight over `outline`).
 *   FIX10 (真机走查 FAIL#1): it now dyes the ROW BORDER (border-accent + a
 *   self-contained 1px inset shadow) — the packaged build's legacy
 *   `.ring-*` utilities compute to box-shadow:none, so the ring chain is
 *   unusable here.
 *
 * Run per-file: `bun test ./apps/electron/src/renderer/components/project-context/__tests__/AssetRow.interaction.isolated.ts`
 */

GlobalRegistrator.register()
setupI18n()

// The row action menu renders through Radix dropdowns — inert stand-ins keep
// the menu items in the DOM without portals (same trick as the library's
// interaction harness).
mock.module('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: (props: { children?: unknown }) => props.children,
  DropdownMenuTrigger: (props: { children?: unknown }) => props.children,
}))
mock.module('@/components/ui/styled-dropdown', () => ({
  StyledDropdownMenuContent: (props: { children?: unknown }) => props.children,
  StyledDropdownMenuItem: (props: { children?: unknown }) => props.children,
  StyledDropdownMenuSeparator: () => null,
}))
// The @polo-ai/ui barrel pulls react-pdf (Vite's ?url pipeline) — replaced
// with the REAL pure classification module, the same stand-in the library's
// suites use.
mock.module('@polo-ai/ui', async () => {
  const real = await import(fileURLToPath(new URL('../../../../../../../packages/ui/src/lib/file-classification.ts', import.meta.url)))
  return {
    classifyFile: real.classifyFile,
    isPreviewableFileName: real.isPreviewableFileName,
    usePlatform: () => ({}),
  }
})

const { render, cleanup, fireEvent, screen } = await import('@testing-library/react')
const { createElement } = await import('react')
const { AssetRow } = await import('../AssetRow')

function asset(partial: Partial<PcAssetDto> & { id: string }): PcAssetDto {
  return {
    name: `File ${partial.id}`,
    tags: [],
    uploaderUserId: 'user-a',
    uploaderDisplayName: 'Alice',
    source: { kind: 'file', note: null },
    status: 'active',
    currentVersion: 1,
    revision: 1,
    pinned: false,
    pinnedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    trashedAt: null,
    trashExpiresAt: null,
    deletedById: null,
    current: {
      version: 1,
      sizeBytes: 1024,
      mime: 'text/markdown',
      checksumSha256: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      createdById: 'user-a',
      processing: 'indexed',
      confirmedAt: null,
      confirmedByUserId: null,
    },
    ...partial,
  }
}

function renderRow(props: Record<string, unknown>) {
  return render(createElement(
    I18nextProvider,
    { i18n },
    createElement(AssetRow as unknown as (props: Record<string, unknown>) => React.ReactElement, props),
  ))
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
})
afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
})

describe('FIX3 复查 (P1-2): the degraded row is inert', () => {
  it('the row-spanning pseudo-element carries NO pointer-events-auto (it must inherit the degraded pointer-events:none)', () => {
    renderRow({ asset: asset({ id: 'a-1' }), onPreview: () => {} })
    const name = screen.getByTestId('pc-asset-name-a-1')
    // The spanning ::after is still there (the whole-row click entry)…
    expect(name.className).toContain('after:absolute')
    expect(name.className).toContain('after:inset-0')
    // …but it no longer re-enables hit testing — the class that defeated
    // the degraded list's pointer-events:none is gone.
    expect(name.className).not.toContain('after:pointer-events-auto')
  })

  it('degraded: the row is marked aria-busy/data-degraded and the click entry stands down', async () => {
    const previews: string[] = []
    renderRow({ asset: asset({ id: 'a-1' }), degraded: true, onPreview: (a: PcAssetDto) => previews.push(a.id) })
    const row = screen.getByTestId('pc-asset-row-a-1')
    expect(row.getAttribute('aria-busy')).toBe('true')
    expect(row.getAttribute('data-degraded')).toBe('true')

    fireEvent.click(screen.getByTestId('pc-asset-name-a-1'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(previews).toEqual([])

    // The degraded flag lifting restores the entry.
    cleanup()
    renderRow({ asset: asset({ id: 'a-1' }), degraded: false, onPreview: (a: PcAssetDto) => previews.push(a.id) })
    expect(screen.getByTestId('pc-asset-row-a-1').getAttribute('data-degraded')).toBeNull()
    fireEvent.click(screen.getByTestId('pc-asset-name-a-1'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(previews).toEqual(['a-1'])
  })
})

describe('FIX3 复查 (P2-8): keyboard activation passes the drag guards', () => {
  it('a click with detail === 0 (Enter/Space activation) previews without a mousedown pair', async () => {
    const previews: string[] = []
    renderRow({ asset: asset({ id: 'a-1' }), onPreview: (a: PcAssetDto) => previews.push(a.id) })
    const name = screen.getByTestId('pc-asset-name-a-1')

    // Keyboard activation: no mousedown ever fires, and event.detail is 0.
    // (A pre-selection on screen used to swallow it via the selection guard.)
    const original = window.getSelection
    window.getSelection = () => ({ toString: () => 'leftover selection' }) as Selection
    try {
      fireEvent.click(name)
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(previews).toEqual(['a-1'])
    } finally {
      window.getSelection = original
    }
  })

  it('a MOUSE click (detail >= 1) with a drag displacement still does not preview', async () => {
    const previews: string[] = []
    renderRow({ asset: asset({ id: 'a-1' }), onPreview: (a: PcAssetDto) => previews.push(a.id) })
    const name = screen.getByTestId('pc-asset-name-a-1')

    // Word-selection drag: detail 1 (a real mouse click) + displacement.
    fireEvent.mouseDown(name, { clientX: 10, clientY: 10 })
    fireEvent.click(name, { clientX: 90, clientY: 14, detail: 1 })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(previews).toEqual([])
  })
})

describe('FIX10 (真机走查 FAIL#1): the activation highlight dyes the row border, off the (packaged-broken) ring chain', () => {
  it('activeInPane rides border-accent + a self-contained 1px inset shadow (the outline stays reserved for the info highlight)', () => {
    renderRow({ asset: asset({ id: 'a-1' }), activeInPane: true, onPreview: () => {} })
    const row = screen.getByTestId('pc-asset-row-a-1')
    expect(row.getAttribute('data-active-in-pane')).toBe('true')
    expect(row.className).toContain('border-accent')
    // The inset shadow's color is baked into the arbitrary value — no ring
    // or shadow-color variable chain the packaged legacy CSS can break.
    // eslint-disable-next-line craft-styles/no-nonstandard-shadows -- pinned FIX10 regression literal (assertion string, not a class application)
    expect(row.className).toContain('shadow-[inset_0_0_0_1px_var(--accent)]')
    // The legacy `.ring-*` utilities override TW4's ring into
    // box-shadow:none — the activation stroke must not lean on it at all.
    expect(row.className).not.toContain('ring-')
    expect(row.className).not.toContain('outline-accent')
  })

  it('「参考了」 highlight and activation coexist: info outline AND accent border both present', () => {
    renderRow({ asset: asset({ id: 'a-1' }), highlight: true, activeInPane: true, onPreview: () => {} })
    const row = screen.getByTestId('pc-asset-row-a-1')
    expect(row.className).toContain('outline-info')
    expect(row.className).toContain('border-accent')
    // Each highlight keeps its own property — no later-class-wins clobber.
    expect(row.className).toContain('outline')
    // eslint-disable-next-line craft-styles/no-nonstandard-shadows -- pinned FIX10 regression literal (assertion string, not a class application)
    expect(row.className).toContain('shadow-[inset_0_0_0_1px')
  })

  it('neither highlight renders when the row is plain', () => {
    renderRow({ asset: asset({ id: 'a-1' }), onPreview: () => {} })
    const row = screen.getByTestId('pc-asset-row-a-1')
    expect(row.className).not.toContain('border-accent')
    expect(row.className).not.toContain('outline-info')
  })
})

describe('POO-384 U6a: the per-asset 处理中 badge faces', () => {
  it('≤120s remaining quotes SECONDS (status.processing, {{seconds}} filled — never the raw {{ }})', () => {
    // Deadline = createdAt + 100s budget + 15s grace ≈ 115s away → seconds tier.
    const createdAt = new Date(Date.now() - 1_000).toISOString()
    renderRow({
      asset: asset({ id: 'a-sec', current: { ...asset({ id: 'a-sec' }).current, processing: 'processing', createdAt } }),
      expectedParsingSeconds: 100,
      onPreview: () => {},
    })
    const badge = screen.getByTestId('pc-asset-status-a-sec')
    expect(badge.textContent).toMatch(/^Processing, about \d+ seconds? remaining$/)
    expect(badge.textContent).not.toContain('{{')
  })

  it('>120s remaining quotes MINUTES (status.processingMinutes, {{minutes}} filled)', () => {
    // Deadline = createdAt + 600s budget + 15s grace ≈ 614s away → minutes tier.
    const createdAt = new Date(Date.now() - 1_000).toISOString()
    renderRow({
      asset: asset({ id: 'a-min', current: { ...asset({ id: 'a-min' }).current, processing: 'processing', createdAt } }),
      expectedParsingSeconds: 600,
      onPreview: () => {},
    })
    const badge = screen.getByTestId('pc-asset-status-a-min')
    expect(badge.textContent).toMatch(/^Processing, about \d+ minutes? remaining$/)
    expect(badge.textContent).not.toContain('{{')
  })

  it('no parsing block in capabilities → the 「可能需要几分钟」 face (processingUnknown)', () => {
    renderRow({
      asset: asset({ id: 'a-unk', current: { ...asset({ id: 'a-unk' }).current, processing: 'processing' } }),
      onPreview: () => {},
    })
    const badge = screen.getByTestId('pc-asset-status-a-unk')
    expect(badge.textContent).toBe('Processing — large files can take a few minutes')
  })

  it('prepTimedOut is reachable WITHOUT capabilities parsing (F3: the timeout face never hides behind processingUnknown)', () => {
    // The hook marked the row timed out while no parsing block was available:
    // the deadline quotes the 300s default budget → ~10 minutes old row is
    // minutes OVER it. Before the F3 fix the unknown-early-return hid this
    // face and the recheck exit was unreachable.
    const createdAt = new Date(Date.now() - 10 * 60_000).toISOString()
    renderRow({
      asset: asset({ id: 'a-out-noparse', current: { ...asset({ id: 'a-out-noparse' }).current, processing: 'processing', createdAt } }),
      prepTimedOut: true,
      onRecheck: () => {},
      onPreview: () => {},
    })
    const badge = screen.getByTestId('pc-asset-status-a-out-noparse')
    expect(badge.textContent).toMatch(/^Processing is past the expected \d+ minute\(s\) — click to retry$/)
    expect(badge.textContent).not.toContain('{{')
    // The recheck exit rides the timeout face.
    expect(badge.getAttribute('data-recheckable')).toBe('true')
  })

  it('the first-seen deadline floor (deadlineFloorAt) lifts the countdown (F4: no expired countdown on a fast clock)', () => {
    // A row first tracked NOW with a 300s budget: its floor deadline is a
    // full budget+grace away even though the server-stamped createdAt reads
    // long past — the countdown must show minutes remaining, not an expired
    // face.
    const createdAt = new Date(Date.now() - 10 * 60_000).toISOString()
    renderRow({
      asset: asset({ id: 'a-floor', current: { ...asset({ id: 'a-floor' }).current, processing: 'processing', createdAt } }),
      expectedParsingSeconds: 300,
      deadlineFloorAt: Date.now() + 300_000 + 15_000,
      onPreview: () => {},
    })
    const badge = screen.getByTestId('pc-asset-status-a-floor')
    expect(badge.textContent).toMatch(/^Processing, about \d+ minutes? remaining$/)
    expect(badge.textContent).not.toContain('{{')
  })

  it('past the deadline (prepTimedOut) quotes the minutes OVER it, and the badge becomes the recheck exit', async () => {
    // Deadline = createdAt + 300s default + 15s grace → ~285s ago → 5 minutes over.
    const createdAt = new Date(Date.now() - 10 * 60_000).toISOString()
    const rechecks: string[] = []
    renderRow({
      asset: asset({ id: 'a-out', current: { ...asset({ id: 'a-out' }).current, processing: 'processing', createdAt } }),
      expectedParsingSeconds: 300,
      prepTimedOut: true,
      onRecheck: (target: PcAssetDto) => rechecks.push(target.id),
    })
    const badge = screen.getByTestId('pc-asset-status-a-out')
    expect(badge.textContent).toMatch(/^Processing is past the expected \d+ minute\(s\) — click to retry$/)
    expect(badge.textContent).not.toContain('{{')
    // The timed-out badge is a BUTTON with the recheck exit.
    expect(badge.getAttribute('data-recheckable')).toBe('true')
  })

  it('a failed version shows the retryable copy (failedRetryable) with its own recheck exit', () => {
    const rechecks: string[] = []
    renderRow({
      asset: asset({ id: 'a-fail', current: { ...asset({ id: 'a-fail' }).current, processing: 'failed' } }),
      onRecheck: (target: PcAssetDto) => rechecks.push(target.id),
    })
    const badge = screen.getByTestId('pc-asset-status-a-fail')
    expect(badge.textContent).toBe('Content parsing failed — click to retry')
    expect(badge.getAttribute('data-recheckable')).toBe('true')
  })
})

describe('POO-384 U6b: the 仅存储 badge condition', () => {
  it('a TEXT-CLASS file never shows 仅存储 — even when the server mislabels it unsupported', () => {
    renderRow({
      asset: asset({ id: 'a-txt', name: 'notes.txt', current: { ...asset({ id: 'a-txt' }).current, processing: 'unsupported' } }),
      storeOnlyFormats: ['zip'],
      onPreview: () => {},
    })
    expect(screen.queryByTestId('pc-asset-status-a-txt')).toBeNull()
  })

  it('a non-text unsupported format shows 仅存储, and a KNOWN extension names itself in the hover hint', () => {
    renderRow({
      asset: asset({ id: 'a-zip', name: 'archive.zip', current: { ...asset({ id: 'a-zip' }).current, processing: 'unsupported', mime: 'application/zip' } }),
      storeOnlyFormats: ['zip'],
      onPreview: () => {},
    })
    const badge = screen.getByTestId('pc-asset-status-a-zip')
    expect(badge.textContent).toBe('Stored only')
    expect(badge.getAttribute('title')).toBe("zip files aren't parsed for content, so they can't be searched; the file can still be downloaded and opened")
  })

  it('an extension NOT on capabilities.parsing.storeOnly degrades to storeOnlyHintUnknown', () => {
    renderRow({
      asset: asset({ id: 'a-odd', name: 'artifact.weird', current: { ...asset({ id: 'a-odd' }).current, processing: 'unsupported', mime: 'application/octet-stream' } }),
      storeOnlyFormats: ['zip'],
      onPreview: () => {},
    })
    const badge = screen.getByTestId('pc-asset-status-a-odd')
    expect(badge.textContent).toBe('Stored only')
    expect(badge.getAttribute('title')).toBe("This format's content isn't parsed, so it can't be searched; the file can be downloaded and opened")
  })
})
