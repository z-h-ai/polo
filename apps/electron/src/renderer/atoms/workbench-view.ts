/**
 * POO-191: TopBar-side mirror of the assistant shell's left-sidebar view state.
 * The bar's brand-slot view controls (sidebar collapse, TopBar) need the
 * pressed state, but that state lives in AppShellContent's local React state —
 * this read-only mirror bridges it.
 *
 * The shell's own state stays the single source of truth: AppShellContent
 * writes here in the same effect that persists the storage key. `null` means
 * the shell has not mounted in this window yet and the controls render
 * neutral instead of guessing. Per-window by design — this is view state, not
 * shared workspace data, and the renderer's default jotai store keeps each
 * window's mirror independent.
 */

import { atom } from 'jotai'

/** Whether the shell's left sidebar is shown. */
export const workbenchSidebarVisibleAtom = atom<boolean | null>(null)
