/**
 * Viewer-state store (POO-449 U4) — viewer UI facts (page number, zoom,
 * panel toggles) survive the viewer's own unmount. Going home unmounts
 * `BrowserAreaContent` entirely (RightSidebarPane), so this state CANNOT
 * live in component state: it lives in this module-level Map keyed by the
 * viewer's state key (the key comes from the nearest
 * `ViewerStateKeyProvider`, see `../context/viewer-state`).
 *
 * Same discipline as the other module-level registries in this package: a
 * bounded Map (200 entries, FIFO eviction) so a long session that opens
 * hundreds of files cannot grow it without limit. The independent popout
 * window is another JS context and starts from empty state (UEV-13 only
 * requires that the viewer is usable there).
 */

/** Per-viewer UI facts a viewer may persist across its own unmounts. */
export interface ViewerViewState {
  /** PDF: current page (1-based). */
  pageNumber?: number
  /** PPT: current slide index (0-based). */
  slideIndex?: number
  /** Zoom mode: fit to container or a manual scale. */
  zoomMode?: 'fit-width' | 'fit-page' | 'manual'
  /** Manual zoom scale (the value used when `zoomMode` is `'manual'`). */
  zoomScale?: number
  /** PDF: table-of-contents panel open. */
  tocOpen?: boolean
  /** PPT: thumbnail rail open. */
  thumbsOpen?: boolean
}

/** Entry cap — FIFO: the oldest distinct key is evicted when exceeded. */
const MAX_ENTRIES = 200

const EMPTY_STATE: ViewerViewState = {}

const store = new Map<string, ViewerViewState>()

function read(key: string | null): ViewerViewState {
  if (!key) return EMPTY_STATE
  return store.get(key) ?? EMPTY_STATE
}

function write(key: string | null, patch: Partial<ViewerViewState>): void {
  if (!key) return
  const current = store.get(key) ?? {}
  // Plain Map.set on an existing key keeps its insertion slot — plain FIFO.
  store.set(key, { ...current, ...patch })
  while (store.size > MAX_ENTRIES) {
    const oldest = store.keys().next()
    if (oldest.done) break
    store.delete(oldest.value)
  }
}

/** Read the viewer state recorded under `key` (empty snapshot when absent). */
export function readViewerViewState(key: string | null): Readonly<ViewerViewState> {
  return read(key)
}

/** Merge `patch` into the viewer state recorded under `key`. */
export function writeViewerViewState(
  key: string | null,
  patch: Partial<ViewerViewState>,
): void {
  write(key, patch)
}

/** Test hooks — the store is module-level, so tests reset it between cases. */
export function viewerViewStateSizeForTests(): number {
  return store.size
}

export function resetViewerStateForTests(): void {
  store.clear()
}
