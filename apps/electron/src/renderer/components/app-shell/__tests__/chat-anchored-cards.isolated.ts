// chat-anchored-cards — the pure anchoring math behind POO-253 / CMD-06
// ephemeral draft cards. The card must sit at the chronological position
// where the draft was proposed: after the last turn that had started by
// then, before whatever came later (the user's next message grows ABOVE it
// instead of the card drifting at the stream tail).
import { describe, expect, it } from 'bun:test'

import { buildAnchoredCardBuckets, resolveAnchoredAtMs, type AnchoredStreamCard } from '../chat-anchored-cards'

function card(id: string, anchoredAt: number): AnchoredStreamCard {
  return { id, anchoredAt, node: null }
}

describe('buildAnchoredCardBuckets', () => {
  it('anchors a card after the last turn that started at/before the proposal time', () => {
    // turn0 (skill work) starts t=100, turn1 (user's next message) starts t=500
    const buckets = buildAnchoredCardBuckets([100, 500], [card('a', 300)])
    expect(buckets.size).toBe(1)
    // inserts BEFORE turn1, i.e. right after the turn that proposed the draft
    expect(buckets.get(1)).toEqual([card('a', 300)])
  })

  it('anchors at the tail when the proposal is the latest event', () => {
    const buckets = buildAnchoredCardBuckets([100, 200], [card('a', 250)])
    expect(buckets.get(2)).toEqual([card('a', 250)])
  })

  it('anchors an empty stream at index 0 (the tail of nothing yet)', () => {
    const buckets = buildAnchoredCardBuckets([], [card('a', 50)])
    expect(buckets.get(0)).toEqual([card('a', 50)])
  })

  it('keeps multiple cards in event order within one bucket and splits later ones', () => {
    // Two drafts proposed inside the same turn, one proposed after turn1 began.
    const buckets = buildAnchoredCardBuckets(
      [100, 500],
      [card('late', 600), card('first', 200), card('second', 300)],
    )
    expect(buckets.get(1)).toEqual([card('first', 200), card('second', 300)])
    expect(buckets.get(2)).toEqual([card('late', 600)])
  })

  it('orders a shared bucket by anchor time even when the input order is reversed', () => {
    const buckets = buildAnchoredCardBuckets([100], [card('later', 300), card('earlier', 200)])
    expect(buckets.get(1)).toEqual([card('earlier', 200), card('later', 300)])
  })

  it('treats a draft fired exactly at a turn start as belonging after it (<=)', () => {
    const buckets = buildAnchoredCardBuckets([100, 200], [card('a', 200)])
    expect(buckets.get(2)).toEqual([card('a', 200)])
  })
})

describe('resolveAnchoredAtMs', () => {
  it('parses ISO strings into ms', () => {
    expect(resolveAnchoredAtMs('2026-12-02T00:00:00.000Z')).toBe(Date.parse('2026-12-02T00:00:00.000Z'))
  })

  it('falls back to now on unparsable input so the card lands at the tail, not above history', () => {
    const now = 1_700_000_000_000
    expect(resolveAnchoredAtMs('not-a-date', now)).toBe(now)
  })
})
