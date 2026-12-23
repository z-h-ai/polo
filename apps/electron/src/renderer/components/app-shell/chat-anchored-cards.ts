/**
 * Anchored stream cards — ephemeral confirmation cards (POO-253 project-skill
 * draft, CMD-06 project-prompt draft) that belong at a POSITION in the
 * conversation instead of being pinned to the bottom of the message stream.
 *
 * Why: the draft card used to render unconditionally at the stream tail, so
 * every message the user sent afterwards appeared ABOVE it and the card
 * drifted out of the conversation's chronological order. Anchoring by the
 * draft event's creation time keeps the card where the proposal happened:
 * after the last turn that had started by then, before whatever came later.
 *
 * Pure module — no React, unit-testable in isolation.
 */
import type { ReactNode } from 'react'

/** A stream card plus the information needed to place it chronologically. */
export interface AnchoredStreamCard {
  /** Stable identity (the draft id) — the React key. */
  id: string
  /** Draft event creation time in ms epoch — the anchor. */
  anchoredAt: number
  node: ReactNode
}

/**
 * Parse a draft event's `createdAt` (ISO string) into an anchor in ms.
 * Unparsable values fall back to "now" so the card lands at the stream tail
 * instead of vanishing above the first turn.
 */
export function resolveAnchoredAtMs(createdAt: string, nowMs: number = Date.now()): number {
  const parsed = Date.parse(createdAt)
  return Number.isFinite(parsed) ? parsed : nowMs
}

/**
 * Map each card to the index it inserts BEFORE in a chronologically ordered
 * turn list: a card belongs AFTER the last turn that had started by the time
 * the draft event fired (a turn's timestamp is its first message's). While
 * the proposing turn is still the latest one this is the stream tail —
 * exactly where the proposal happened — and later turns (the user's next
 * message) grow BELOW the card, so it stays put.
 *
 * Cards sharing a bucket are ordered by anchor time (stable for ties), so a
 * mixed skill/prompt bucket reads in event order.
 *
 * Returns a Map keyed by the insertion index (turn-array coordinates;
 * `turns.length` = the tail), each holding the cards in event order. An empty
 * turn list anchors everything at index 0, i.e. the tail of an empty stream.
 */
export function buildAnchoredCardBuckets(
  turnTimestamps: readonly number[],
  cards: readonly AnchoredStreamCard[],
): Map<number, AnchoredStreamCard[]> {
  const anchored = [...cards].map((card, inputIndex) => ({ card, inputIndex }))
  anchored.sort((a, b) => (a.card.anchoredAt - b.card.anchoredAt) || (a.inputIndex - b.inputIndex))
  const buckets = new Map<number, AnchoredStreamCard[]>()
  for (const { card } of anchored) {
    let insertAt = 0
    while (insertAt < turnTimestamps.length && turnTimestamps[insertAt]! <= card.anchoredAt) {
      insertAt++
    }
    const bucket = buckets.get(insertAt)
    if (bucket) {
      bucket.push(card)
    } else {
      buckets.set(insertAt, [card])
    }
  }
  return buckets
}
