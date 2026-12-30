import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import * as React from 'react'
import type { MentionInputElement } from '@/components/ui/mention-menu'
import type { AssetMentionHit, UseAssetMentionResult } from '../AssetMentionPopover'
import type { PcAssetListResponse, PcSearchResponse } from '@polo-ai/shared/protocol'

/**
 * POO-196 AssetMentionPopover (isolated happy-dom render): the `@` trigger
 * lifecycle over the composer contract — debounced search, keyboard
 * navigation (↑/↓/Enter/Esc), trigger-text stripping on pick, the empty face
 * that never steals Enter, and the degraded note.
 */

GlobalRegistrator.register()
setupI18n()

const { cleanup, fireEvent, render, screen, waitFor, act } = await import('@testing-library/react')
const { createElement, useCallback, useRef, useState } = React
const { AssetMentionPopover, useAssetMention } = await import('../AssetMentionPopover')

interface HarnessHandles {
  state: UseAssetMentionResult | null
}

function makeSearch(response: PcSearchResponse, calls: string[]) {
  return async (q: string): Promise<PcSearchResponse> => {
    calls.push(q)
    return response
  }
}

function Harness(props: {
  search: (q: string) => Promise<PcSearchResponse>
  onPick: (hit: AssetMentionHit) => void
  applied: Array<{ value: string; cursor: number }>
  handles: HarnessHandles
  /** POO-618: the bare-`@` shelf source (pcListAssets wrapper stand-in). */
  listDefault?: () => Promise<PcAssetListResponse>
  /** POO-618: the 「查看全部资料」 exit (project files view switch stand-in). */
  onOpenLibrary?: () => void
  /** POO-619: the caret rect the stubbed editor reports (anchor primary path). */
  caretRect?: DOMRect | null
  /** POO-619: the container rect the stubbed editor reports (anchor fallback). */
  containerRect?: DOMRect
  /** POO-620 PSH-01: the composer's listbox id wiring (absent elsewhere). */
  listId?: string
  /** POO-620 PSH-01: captures the highlighted-row reports. */
  onActiveOptionChange?: (active: { listId: string; optionId: string | null } | null) => void
}) {
  const inputRef = useRef<MentionInputElement | null>(null)
  const [applied, setApplied] = useState({ value: '', cursor: 0 })
  const applyInputValue = useCallback((value: string, cursor: number) => {
    props.applied.push({ value, cursor })
    setApplied({ value, cursor })
  }, [props.applied])
  const state = useAssetMention({
    enabled: true,
    inputRef,
    search: props.search,
    listDefault: props.listDefault,
    onPick: props.onPick,
    applyInputValue,
  })
  props.handles.state = state
  return createElement(
    'div',
    null,
    createElement('input', {
      'data-testid': 'feed',
      value: applied.value,
      onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
        const el = event.currentTarget
        // happy-dom types selectionStart as nullable; adapt to the hook's
        // MentionInputElement contract (caret rect stays on the fallback path).
        inputRef.current = {
          getBoundingClientRect: () => props.containerRect ?? el.getBoundingClientRect(),
          getCaretRect: () => (props.caretRect !== undefined ? props.caretRect : null),
          value: el.value,
          selectionStart: el.selectionStart ?? el.value.length,
        }
        state.handleInputChanged(el.value, el.selectionStart ?? el.value.length)
      },
    }),
    createElement('button', {
      type: 'button',
      'data-testid': 'key-down',
      onClick: () => state.handleKeyDown({ key: 'ArrowDown' }),
    }),
    createElement('button', {
      type: 'button',
      'data-testid': 'key-up',
      onClick: () => state.handleKeyDown({ key: 'ArrowUp' }),
    }),
    createElement('button', {
      type: 'button',
      'data-testid': 'key-enter',
      onClick: () => state.handleKeyDown({ key: 'Enter' }),
    }),
    createElement('button', {
      type: 'button',
      'data-testid': 'key-esc',
      onClick: () => state.handleKeyDown({ key: 'Escape' }),
    }),
    createElement('input', {
      'data-testid': 'applied-value',
      readOnly: true,
      value: applied.value,
    }),
    createElement(AssetMentionPopover, {
      state,
      onChoose: props.onPick,
      onOpenLibrary: props.onOpenLibrary,
      // POO-620 PSH-01: the composer wires these; the harness captures the
      // reports when the test passes an id (undefined → panel without ids,
      // the pre-POO-620 shape all other tests ride).
      listId: props.listId,
      onActiveOptionChange: props.onActiveOptionChange,
    }),
  )
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const SEARCH_RESPONSE: PcSearchResponse = {
  degraded: false,
  hits: [
    { assetId: 'asset-1', version: 3, name: 'Spec.md', tags: [{ id: 'requirement', label: 'requirement', preset: true }], snippet: 'the bounded spec', score: 0.9 },
    { assetId: 'asset-2', version: 1, name: 'Design.html', tags: [], snippet: null, score: 0.5 },
  ],
}

/** POO-618: a minimal shelf row — only what the fold-out reads (the list
 * response's existing `assets[].current.processing` is the preparing signal). */
function makeShelfAsset(id: string, name: string, version: number, processing: 'processing' | 'indexed'): PcAssetListResponse['assets'][number] {
  return {
    id,
    name,
    uploaderUserId: 'user-1',
    uploaderDisplayName: null,
    source: { kind: 'file', note: null },
    status: 'active',
    currentVersion: version,
    revision: version,
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    trashedAt: null,
    trashExpiresAt: null,
    deletedById: null,
    current: {
      version,
      sizeBytes: 1024,
      mime: 'text/markdown',
      createdAt: '2026-12-30T00:00:00.000Z',
      createdById: 'user-1',
      createdByName: null,
      processing,
      confirmedAt: null,
      confirmedByUserId: null,
    },
  } as never
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
})
afterEach(cleanup)

function mountHarness(options: {
  response?: PcSearchResponse
  /** Full search override (takes precedence over `response`). */
  search?: (q: string) => Promise<PcSearchResponse>
  onPick?: (hit: AssetMentionHit) => void
  listDefault?: () => Promise<PcAssetListResponse>
  onOpenLibrary?: () => void
  /** POO-619: stubbed caret rect (anchor primary path). */
  caretRect?: DOMRect | null
  /** POO-619: stubbed container rect (anchor fallback). */
  containerRect?: DOMRect
  /** POO-620 PSH-01: the composer's listbox id wiring. */
  listId?: string
  /** POO-620 PSH-01: captures the highlighted-row reports. */
  onActiveOptionChange?: (active: { listId: string; optionId: string | null } | null) => void
}) {
  const calls: string[] = []
  const applied: Array<{ value: string; cursor: number }> = []
  const picks: AssetMentionHit[] = []
  const handles: HarnessHandles = { state: null }
  const onPick = options.onPick ?? ((hit: AssetMentionHit) => picks.push(hit))
  const search = options.search
    ? async (q: string) => {
      calls.push(q)
      return options.search!(q)
    }
    : makeSearch(options.response ?? SEARCH_RESPONSE, calls)
  const view = render(createElement(
    I18nextProvider,
    { i18n },
    createElement(Harness, {
      search,
      onPick,
      applied,
      handles,
      listDefault: options.listDefault,
      onOpenLibrary: options.onOpenLibrary,
      caretRect: options.caretRect,
      containerRect: options.containerRect,
      listId: options.listId,
      onActiveOptionChange: options.onActiveOptionChange,
    }),
  ))
  return { calls, applied, picks, handles, view }
}

function type(query: string) {
  const feed = screen.getByTestId('feed') as HTMLInputElement
  fireEvent.change(feed, { target: { value: query, selectionStart: query.length } })
}

describe('AssetMentionPopover (POO-196)', () => {
  it('opens on @, debounces the query onto one search, and lists the hits with versions', async () => {
    const { calls } = mountHarness({})

    // Bare `@` opens the popover without burning a search.
    type('@')
    expect(screen.getByTestId('pc-mention-popover')).toBeTruthy()
    await act(async () => { await sleep(340) })
    expect(calls).toEqual([])

    // Typing the query coalesces into ONE debounced call per quiet window.
    type('@sp')
    await act(async () => { await sleep(80) })
    type('@spec')
    await act(async () => { await sleep(340) })
    expect(calls).toEqual(['spec'])

    await waitFor(() => expect(screen.getByTestId('pc-mention-option-asset-1')).toBeTruthy())
    expect(screen.getByTestId('pc-mention-option-asset-1').textContent).toContain('Spec.md')
    expect(screen.getByTestId('pc-mention-option-asset-1').textContent).toContain('v3')
    expect(screen.getByTestId('pc-mention-option-asset-2').textContent).toContain('Design.html')
  })

  it('keyboard contract: ↓/↑ move the highlight, Enter picks and strips the @query token, Esc closes', async () => {
    const { picks, applied } = mountHarness({})
    type('@spec')
    await screen.findByTestId('pc-mention-option-asset-1')

    // POO-618: the popover rides the shared FlatPanel family, so the row
    // highlight contract is `data-selected` (was `data-highlighted` pre-migration).
    // First option highlighted by default.
    expect(screen.getByTestId('pc-mention-option-asset-1').getAttribute('data-selected')).toBe('true')
    fireEvent.click(screen.getByTestId('key-down'))
    expect(screen.getByTestId('pc-mention-option-asset-1').getAttribute('data-selected')).toBe('false')
    expect(screen.getByTestId('pc-mention-option-asset-2').getAttribute('data-selected')).toBe('true')
    // ↑ back to the first, then ↑ once more wraps around to the last.
    fireEvent.click(screen.getByTestId('key-up'))
    expect(screen.getByTestId('pc-mention-option-asset-1').getAttribute('data-selected')).toBe('true')
    fireEvent.click(screen.getByTestId('key-up'))
    expect(screen.getByTestId('pc-mention-option-asset-2').getAttribute('data-selected')).toBe('true')
    // One more ↑ returns to the first option for the pick below.
    fireEvent.click(screen.getByTestId('key-up'))
    expect(screen.getByTestId('pc-mention-option-asset-1').getAttribute('data-selected')).toBe('true')

    // Enter picks the highlighted option (identity fields; the option may carry
    // display extras like snippet/tags which the draft chip ignores)…
    fireEvent.click(screen.getByTestId('key-enter'))
    expect(picks).toHaveLength(1)
    expect(picks[0]).toMatchObject({ assetId: 'asset-1', version: 3, name: 'Spec.md' })
    // …and the @query token is stripped from the composer text (becomes a chip).
    expect(applied).toEqual([{ value: '', cursor: 0 }])
    // The popover closes after a pick.
    expect(screen.queryByTestId('pc-mention-popover')).toBeNull()
  })

  it('Esc closes without picking; Enter with zero hits does not steal the send', async () => {
    const { picks } = mountHarness({ response: { degraded: false, hits: [] } })
    type('@nothing')
    await act(async () => { await sleep(340) })
    await screen.findByTestId('pc-mention-empty')

    // Enter over an empty list returns false — the composer keeps its send key.
    expect(screen.queryByTestId('pc-mention-option-asset-1')).toBeNull()
    fireEvent.click(screen.getByTestId('key-enter'))
    expect(picks).toHaveLength(0)

    fireEvent.click(screen.getByTestId('key-esc'))
    expect(screen.queryByTestId('pc-mention-popover')).toBeNull()
  })

  it('a degraded index answer shows the name-and-tags-only note', async () => {
    mountHarness({ response: { degraded: true, hits: [{ assetId: 'asset-1', version: 1, name: 'Spec.md', tags: [], snippet: null, score: null }] } })
    type('@spec')
    await act(async () => { await sleep(340) })
    expect(await screen.findByTestId('pc-mention-degraded')).toBeTruthy()
  })

  it('a search failure shows its own error face (never the empty face)', async () => {
    const calls: string[] = []
    const applied: Array<{ value: string; cursor: number }> = []
    const picks: AssetMentionHit[] = []
    const handles: HarnessHandles = { state: null }
    render(createElement(
      I18nextProvider,
      { i18n },
      createElement(Harness, {
        search: async (q: string) => {
          calls.push(q)
          throw Object.assign(new Error('down'), { code: 'pc_service_unavailable' })
        },
        onPick: (hit: AssetMentionHit) => picks.push(hit),
        applied,
        handles,
      }),
    ))
    type('@boom')
    await act(async () => { await sleep(340) })
    expect(await screen.findByTestId('pc-mention-error')).toBeTruthy()
    expect(screen.queryByTestId('pc-mention-empty')).toBeNull()
    expect(picks).toHaveLength(0)
  })
})

/**
 * POO-618 定案 Q1/Q3 — the bare-`@` 资料货架 and the three face exits
 * (SHF-01/02/03). The shelf rides listDefault into the SAME options the
 * search fills; a failed shelf load falls back to the guide face silently;
 * the empty/error/preparing faces carry pointer-only exits that never put a
 * keyboard-selectable row between Enter and the send.
 */
describe('AssetMentionPopover POO-618 — shelf and face exits', () => {
  const SHELF: PcAssetListResponse = {
    assets: [
      makeShelfAsset('shelf-1', 'Requirements.md', 4, 'indexed'),
      makeShelfAsset('shelf-2', 'Dataset.csv', 1, 'processing'),
    ],
    canManage: false,
  }

  it('a bare @ opens the shelf from listDefault without burning a search (SHF-01)', async () => {
    const listCalls: number[] = []
    const { calls } = mountHarness({
      listDefault: () => {
        listCalls.push(1)
        return Promise.resolve(SHELF)
      },
    })

    type('@')
    // While the shelf loads the popover shows the searching face.
    expect(screen.getByTestId('pc-mention-popover').getAttribute('data-face')).toBe('searching')
    await screen.findByTestId('pc-mention-option-shelf-1')

    // The shelf landed in the option slots (recent-first wire order kept),
    // and NO query search was burned.
    expect(listCalls).toHaveLength(1)
    expect(calls).toEqual([])
    expect(screen.getByTestId('pc-mention-popover').getAttribute('data-face')).toBe('results')
    expect(screen.getByTestId('pc-mention-option-shelf-1').textContent).toContain('Requirements.md')
    expect(screen.getByTestId('pc-mention-option-shelf-1').textContent).toContain('v4')
    expect(screen.getByTestId('pc-mention-option-shelf-2').textContent).toContain('Dataset.csv')
    // Enter over the shelf picks the highlighted asset (keyboard parity with
    // the searched results).
    fireEvent.click(screen.getByTestId('key-enter'))
    expect(screen.queryByTestId('pc-mention-popover')).toBeNull()
  })

  it('typing swaps the shelf for the search; clearing back to @ reloads the shelf (SHF-02)', async () => {
    const { calls } = mountHarness({
      listDefault: () => Promise.resolve(SHELF),
    })

    type('@')
    await screen.findByTestId('pc-mention-option-shelf-1')

    // Typing filters through the debounced search and replaces the rows.
    type('@spec')
    await act(async () => { await sleep(340) })
    expect(calls).toEqual(['spec'])
    await screen.findByTestId('pc-mention-option-asset-1')
    expect(screen.queryByTestId('pc-mention-option-shelf-1')).toBeNull()

    // Clearing back to the bare @ returns to the shelf.
    type('@')
    await screen.findByTestId('pc-mention-option-shelf-1')
    expect(screen.queryByTestId('pc-mention-option-asset-1')).toBeNull()
  })

  it('a failed shelf load falls back to the guide face silently (定案: 不打扰)', async () => {
    mountHarness({
      listDefault: () => Promise.reject(new Error('down')),
    })

    type('@')
    await act(async () => { await sleep(20) })
    expect(screen.getByTestId('pc-mention-popover').getAttribute('data-face')).toBe('guide')
    expect(screen.getByTestId('pc-mention-guide')).toBeTruthy()
    expect(screen.queryByTestId('pc-mention-error')).toBeNull()
    expect(screen.queryByTestId('pc-mention-searching')).toBeNull()
  })

  it('the empty face carries the 查看全部资料 exit; Enter still sends over it (SHF-03)', async () => {
    const libraryJumps: number[] = []
    mountHarness({
      response: { degraded: false, hits: [] },
      onOpenLibrary: () => libraryJumps.push(1),
    })

    type('@nothing')
    await act(async () => { await sleep(340) })
    await screen.findByTestId('pc-mention-empty')

    // Enter over the empty face does NOT pick — the send must keep working
    // (the exit row is pointer-only, never a keyboard-selectable row).
    fireEvent.click(screen.getByTestId('key-enter'))
    expect(screen.getByTestId('pc-mention-popover')).toBeTruthy()

    // The exit button jumps to the library and closes the popover.
    // P3-12: the testid names the ACTION (查看全部资料), not "retry".
    fireEvent.click(screen.getByTestId('pc-mention-empty-view-all'))
    expect(libraryJumps).toHaveLength(1)
    expect(screen.queryByTestId('pc-mention-popover')).toBeNull()
  })

  it('the error face carries a plain-language reason and a retry that replays the last search', async () => {
    let attempts = 0
    const { calls } = mountHarness({
      search: async () => {
        attempts += 1
        if (attempts === 1) throw new Error('down')
        return { degraded: false, hits: [{ assetId: 'asset-1', version: 3, name: 'Spec.md', tags: [], snippet: null, score: 0.9 }] }
      },
    })

    type('@spec')
    await act(async () => { await sleep(340) })
    await screen.findByTestId('pc-mention-error')

    // Retry replays the SAME last non-empty query.
    fireEvent.click(screen.getByTestId('pc-mention-error-retry'))
    await screen.findByTestId('pc-mention-option-asset-1')
    expect(calls).toEqual(['spec', 'spec'])
  })

  it('the preparing signal (existing current.processing field) adds the library pointer on top of the shelf', async () => {
    mountHarness({
      listDefault: () => Promise.resolve(SHELF),
      onOpenLibrary: () => {},
    })

    type('@')
    await screen.findByTestId('pc-mention-option-shelf-1')
    expect(screen.getByTestId('pc-mention-preparing')).toBeTruthy()

    // The preparing row is NOT keyboard-selectable: ↑↓/Enter still operate
    // the two asset rows (selectableCount stays 2).
    expect(screen.getByTestId('pc-mention-option-shelf-1').getAttribute('data-selected')).toBe('true')
    fireEvent.click(screen.getByTestId('key-enter'))
    expect(screen.queryByTestId('pc-mention-popover')).toBeNull()
  })

  it('a shelf with no preparing rows shows no preparing face (无信号不显示)', async () => {
    mountHarness({
      listDefault: () => Promise.resolve({
        assets: [makeShelfAsset('shelf-1', 'Requirements.md', 4, 'indexed')],
        canManage: false,
      }),
    })

    type('@')
    await screen.findByTestId('pc-mention-option-shelf-1')
    expect(screen.queryByTestId('pc-mention-preparing')).toBeNull()
  })

  it('⌘Enter is never a row pick, even over a full shelf (Q5)', () => {
    const picks: AssetMentionHit[] = []
    const { handles } = mountHarness({
      listDefault: () => Promise.resolve(SHELF),
      onPick: (hit) => picks.push(hit),
    })
    type('@')
    // The shelf is still loading (selectableCount > 0 only after rows land) —
    // assert against the hook contract directly with rows present.
    return waitFor(() => {
      expect(handles.state?.options.length).toBeGreaterThan(0)
    }).then(() => {
      const consumed = handles.state!.handleKeyDown({ key: 'Enter', metaKey: true })
      expect(consumed).toBe(false)
      expect(picks).toHaveLength(0)
    })
  })

  // POO-619 COR-03 — Shift+Enter breaks a line in the draft; over a full
  // shelf it must NOT pick the highlighted row.
  it('Shift+Enter is never a row pick (COR-03); plain Enter still picks', () => {
    const picks: AssetMentionHit[] = []
    const { handles } = mountHarness({
      listDefault: () => Promise.resolve(SHELF),
      onPick: (hit) => picks.push(hit),
    })
    type('@')
    return waitFor(() => {
      expect(handles.state?.options.length).toBeGreaterThan(0)
    }).then(() => {
      const consumed = handles.state!.handleKeyDown({ key: 'Enter', shiftKey: true })
      expect(consumed).toBe(false)
      expect(picks).toHaveLength(0)
      // Plain Enter still picks (control).
      const picked = handles.state!.handleKeyDown({ key: 'Enter' })
      expect(picked).toBe(true)
      expect(picks).toHaveLength(1)
    })
  })

  // P1-3 — the shelf fires IMMEDIATELY on the bare `@` while typing only
  // schedules a debounced search (300ms). A shelf response that lands in that
  // window must be DROPPED, never rendered as if it matched the query the
  // user is typing (the old seq-only guard passed it: typing does not bump
  // the sequence — only the search's eventual fire does).
  it('a shelf response landing after the first keystroke is dropped, never shown as the query results (P1-3)', async () => {
    const slowShelf = () => new Promise<PcAssetListResponse>((resolve) => {
      setTimeout(() => resolve(SHELF), 50)
    })
    const { handles } = mountHarness({
      listDefault: slowShelf,
      response: SEARCH_RESPONSE,
    })

    type('@')
    // Type BEFORE the shelf answers (20ms < 50ms): the live query is no
    // longer empty, the panel must retire the shelf at once.
    await act(async () => { await sleep(20) })
    type('@spec')
    await act(async () => { await sleep(60) })

    // The shelf HAS landed by now (50ms) — and must NOT appear as the
    // query's results.
    expect(screen.queryByTestId('pc-mention-option-shelf-1')).toBeNull()
    expect(screen.queryByTestId('pc-mention-option-shelf-2')).toBeNull()
    expect(handles.state!.query).toBe('spec')
    // The panel holds the searching face while the debounced search is in
    // flight — not "results" over stale shelf rows.
    expect(screen.getByTestId('pc-mention-popover').getAttribute('data-face')).toBe('searching')

    // The real search lands and takes over.
    await act(async () => { await sleep(340) })
    await screen.findByTestId('pc-mention-option-asset-1')
    expect(screen.getByTestId('pc-mention-popover').getAttribute('data-face')).toBe('results')
  })

  // P2-7 — a bare `@` distinguishes a CONFIRMED-empty shelf (the shelf
  // answered with zero assets → the empty face, with the library exit when
  // wired) from no shelf at all (no listDefault, or the load failed → the
  // guide face).
  it('a loaded-but-empty shelf shows the EMPTY face (查看全部资料), not the guide face (P2-7)', async () => {
    const libraryJumps: number[] = []
    mountHarness({
      listDefault: () => Promise.resolve({ assets: [], canManage: false }),
      onOpenLibrary: () => libraryJumps.push(1),
    })

    type('@')
    await act(async () => { await sleep(20) })
    expect(screen.getByTestId('pc-mention-popover').getAttribute('data-face')).toBe('empty')
    expect(screen.getByTestId('pc-mention-empty')).toBeTruthy()
    expect(screen.queryByTestId('pc-mention-guide')).toBeNull()
    // The exit rides the empty face (pointer-only, P3-12 testid).
    fireEvent.click(screen.getByTestId('pc-mention-empty-view-all'))
    expect(libraryJumps).toHaveLength(1)
    expect(screen.queryByTestId('pc-mention-popover')).toBeNull()
  })

  it('a bare @ with NO listDefault wired keeps the guide face (P2-7 control)', async () => {
    mountHarness({})
    type('@')
    await act(async () => { await sleep(20) })
    expect(screen.getByTestId('pc-mention-popover').getAttribute('data-face')).toBe('guide')
    expect(screen.getByTestId('pc-mention-guide')).toBeTruthy()
    expect(screen.queryByTestId('pc-mention-empty')).toBeNull()
  })

  // P3-9 — the preparing signal belongs to the SHELF answer: a search path
  // clears it, or the stale preparing row would linger under the query's
  // results.
  it('searching after a preparing shelf clears the preparing row (P3-9)', async () => {
    mountHarness({
      listDefault: () => Promise.resolve(SHELF),
      response: SEARCH_RESPONSE,
    })

    type('@')
    await screen.findByTestId('pc-mention-option-shelf-1')
    expect(screen.getByTestId('pc-mention-preparing')).toBeTruthy()

    type('@spec')
    await act(async () => { await sleep(340) })
    await screen.findByTestId('pc-mention-option-asset-1')
    expect(screen.queryByTestId('pc-mention-preparing')).toBeNull()
    expect(screen.getByTestId('pc-mention-popover').getAttribute('data-face')).toBe('results')
  })
})

/**
 * POO-619 COR-02 — the asset popover applies the SAME trigger-validity gate
 * as the generic @ menu (`isValidMentionTrigger`): the @ must start a token
 * (line start / after whitespace / after an opening bracket). An email
 * address typed into the composer must never float the 资料面板.
 */
describe('AssetMentionPopover POO-619 — email addresses do not trigger the popover (COR-02)', () => {
  it('typing name@example.com never opens the popover and burns no search', async () => {
    const { calls } = mountHarness({})
    for (const text of ['n', 'na', 'name', 'name@', 'name@ex', 'name@example', 'name@example.com']) {
      type(text)
      await act(async () => { await sleep(20) })
      expect(screen.queryByTestId('pc-mention-popover')).toBeNull()
    }
    await act(async () => { await sleep(340) })
    expect(calls).toEqual([])
  })

  it('an @ preceded by a letter does not open the popover', () => {
    const { handles } = mountHarness({})
    type(' foo@bar')
    expect(handles.state!.isOpen).toBe(false)
    expect(screen.queryByTestId('pc-mention-popover')).toBeNull()
  })

  it('an @ preceded by whitespace still opens the popover', async () => {
    mountHarness({})
    type('hello @spec')
    await screen.findByTestId('pc-mention-popover')
  })

  it('an @ preceded by an opening bracket still opens the popover', async () => {
    mountHarness({})
    type('(@spec')
    await screen.findByTestId('pc-mention-popover')
  })

  it('a mid-word @ closes a popover the caret later invalidated', () => {
    const { handles } = mountHarness({})
    type('@spec')
    expect(handles.state!.isOpen).toBe(true)
    // The user moves the caret to the start and types a word before the @:
    // the trigger is now mid-word and the popover must close.
    type('name@spec')
    expect(handles.state!.isOpen).toBe(false)
    expect(screen.queryByTestId('pc-mention-popover')).toBeNull()
  })
})

/**
 * POO-619 COR-01 — the caret anchor goes through the SHARED resolver
 * (`resolveComposerFloatAnchor`), not a hand-copied fallback. The hook's
 * `position` is the observable: primary = the editor's real caret rect,
 * fallback = the container estimate (the MentionInputElement stub carries no
 * `element`, so the resolver's deterministic 20px default line-height applies).
 */
describe('AssetMentionPopover POO-619 — the caret anchor uses the shared resolver', () => {
  function makeRect(init: { left: number; top: number; width: number; height: number }): DOMRect {
    return {
      left: init.left,
      top: init.top,
      width: init.width,
      height: init.height,
      right: init.left + init.width,
      bottom: init.top + init.height,
      x: init.left,
      y: init.top,
      toJSON: () => ({}),
    } as unknown as DOMRect
  }

  it('prefers the editor caret rect for the anchor (primary path)', () => {
    const { handles } = mountHarness({
      caretRect: makeRect({ left: 321, top: 445, width: 1, height: 18 }),
    })
    type('@spec')
    expect(handles.state!.isOpen).toBe(true)
    expect(handles.state!.position).toEqual({ x: 321, y: 445 })
  })

  it('falls back to the container estimate when the caret is not measurable', () => {
    const { handles } = mountHarness({
      caretRect: null,
      containerRect: makeRect({ left: 100, top: 200, width: 400, height: 200 }),
    })
    // No caret rect → the resolver anchors to the container's left edge and
    // estimates the caret row's bottom edge (top + 1 × 20 — the single-line
    // stub feed has no newline before the caret; no `element` is exposed on
    // the stub, so the resolver's default line-height applies).
    type('@spec')
    expect(handles.state!.isOpen).toBe(true)
    expect(handles.state!.position).toEqual({ x: 100, y: 200 + 1 * 20 })
  })

  it('keeps the last anchor when the container rect carries no layout (zero-rect defense)', () => {
    const { handles } = mountHarness({ caretRect: null })
    type('@spec')
    expect(handles.state!.isOpen).toBe(true)
    // happy-dom reports an all-zero container rect — the shared resolver
    // refuses to anchor (the old hand-copied fallback would have "anchored"
    // to rect.top + 20 regardless).
    expect(handles.state!.position).toEqual({ x: 0, y: 0 })
  })
})

// ============================================================================
// POO-620 PSH-01 — the composer-asset float reports its highlighted row so
// the editor's aria-activedescendant can point at it (DOM semantic chain:
// reported id → real [role="option"][aria-selected="true"] in the listbox).
// ============================================================================
describe('AssetMentionPopover — aria 接线（POO-620 PSH-01）', () => {
  it('reports the highlighted row while open and null when closed', async () => {
    const reported: Array<{ listId: string; optionId: string | null } | null> = []
    mountHarness({
      listId: 'composer-asset-list',
      onActiveOptionChange: (active) => reported.push(active),
    })
    type('@spec')
    await screen.findByTestId('pc-mention-option-asset-1')

    // Open with two selectable rows: the editor's descendant pointer target
    // exists, is an option, and carries the highlight.
    expect(reported[reported.length - 1]).toEqual({ listId: 'composer-asset-list', optionId: 'composer-asset-list-opt-0' })
    const list = document.getElementById('composer-asset-list')
    expect(list).toBeTruthy()
    expect(list!.getAttribute('role')).toBe('listbox')
    const row = document.getElementById('composer-asset-list-opt-0')
    expect(row).toBeTruthy()
    expect(row!.getAttribute('role')).toBe('option')
    expect(row!.getAttribute('aria-selected')).toBe('true')

    // ↓ moves the highlight; the report follows.
    fireEvent.click(screen.getByTestId('key-down'))
    expect(reported[reported.length - 1]).toEqual({ listId: 'composer-asset-list', optionId: 'composer-asset-list-opt-1' })
    expect(document.getElementById('composer-asset-list-opt-1')!.getAttribute('aria-selected')).toBe('true')
    expect(document.getElementById('composer-asset-list-opt-0')!.getAttribute('aria-selected')).toBe('false')

    // Esc closes → null (no dangling descendant on the editor).
    fireEvent.click(screen.getByTestId('key-esc'))
    expect(screen.queryByTestId('pc-mention-popover')).toBeNull()
    expect(reported[reported.length - 1]).toBeNull()
  })

  // POO-620 审查 P3-3 — a status face is still an OPEN listbox: the report
  // keeps the list id (the editor's aria-controls stays alive) and drops only
  // the optionId (nothing may point at a missing row).
  it('the status faces (no options) keep the list id, drop only the option', async () => {
    const reported: Array<{ listId: string; optionId: string | null } | null> = []
    mountHarness({
      listId: 'composer-asset-list',
      onActiveOptionChange: (active) => reported.push(active),
      response: { degraded: false, hits: [] },
    })
    type('@nothing')
    await act(async () => { await sleep(340) })
    // The zero-hit face renders (no option rows exist)…
    expect(screen.getByTestId('pc-mention-popover')).toBeTruthy()
    expect(document.getElementById('composer-asset-list-opt-0')).toBeNull()
    // …and the report carries the list with NO option id.
    expect(reported[reported.length - 1]).toEqual({ listId: 'composer-asset-list', optionId: null })
  })
})
