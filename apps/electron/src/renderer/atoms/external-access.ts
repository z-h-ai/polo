/**
 * External-access (POO-670 C3) overlay request queues — the AppShell-mounted
 * overlay host is the only writer; the two overlay dialogs are the readers.
 *
 * The main process pushes `extAccess:pairRequested` / `extAccess:confirmRequested`
 * to ALL windows, so every window holds the same queue and renders the same
 * card. The FIRST window to answer rides `pairRespond`/`confirmRespond`; the
 * server settles the request and pushes `pairResolved`/`confirmResolved` back
 * to all — every window (the actor included) drops the matching entry on the
 * resolved push, which is what makes the overlay idempotent and self-closing
 * (AC-C3-10). The once-per-id answer guard lives in the host's refs (no
 * rendering depends on it — nothing to store here).
 *
 * Jotai default store (module-level) is the right home: one renderer process
 * IS one window, and a second window is a separate process with its own store.
 */

import { atom } from 'jotai'
import type { CapabilityConfirmRequest, PairRequestedEvent } from '@polo-ai/shared/protocol'

/** Pending pairing requests awaiting the user's allow/deny (FIFO by arrival). */
export const extAccessPendingPairsAtom = atom<PairRequestedEvent[]>([])

/** Pending high-risk confirmations awaiting the user's allow/deny (FIFO). */
export const extAccessPendingConfirmsAtom = atom<CapabilityConfirmRequest[]>([])
