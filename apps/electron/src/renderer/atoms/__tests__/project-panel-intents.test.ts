import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test'
import { getDefaultStore } from 'jotai'
import {
  PROJECT_PANEL_INTENT_TTL_MS,
  clearProjectPanelIntent,
  consumeProjectPanelIntent,
  enqueueProjectPanelIntent,
  peekProjectPanelIntent,
  projectPanelIntentAtom,
  type ProjectPanelIntent,
} from '../project-panel-intents'

/**
 * POO-430 U3 — the panel-intent atom's contract, at the store layer:
 *
 * - default null; every enqueue writes a NEW nonce (even for a repeated
 *   (projectId, intent) pair) so a consumer's effect re-fires;
 * - POO-430 Fix-C: the consumers PEEK — `peekProjectPanelIntent` matches
 *   projectId+intent and returns true WITHOUT clearing the atom (the
 *   consume-on-read design lost the panel state to the landing remount
 *   race); a mismatched peek (another project, another panel, an empty atom,
 *   or a TTL-expired intent) returns false and leaves the atom untouched;
 * - the LEGACY consume (matched read REMOVES the atom, exactly-once) is kept
 *   for backward compatibility and covered here — no production consumer
 *   calls it anymore;
 * - a mismatched consume (another project, another panel, or an empty atom)
 *   returns false and leaves the atom untouched — the rightful consumer
 *   still sees the intent (a sibling project tab must never steal it);
 * - POO-430 Fix-A (review): every intent carries `enqueuedAt`, and a consume
 *   of a TTL-expired intent DROPS it (atom cleared, false returned) — an
 *   intent whose entry landed with no mounted consumer must never pop a
 *   panel on some later visit to that project;
 * - POO-430 Fix-C: enqueue arms a module-level TTL auto-clear timer — 10s
 *   after the LATEST enqueue the atom clears itself, acted on or not (a
 *   repeat enqueue resets the clock; `clearProjectPanelIntent` cancels it).
 */

const store = getDefaultStore()

beforeEach(() => {
  // clearProjectPanelIntent (not a bare set) — it also cancels the module
  // auto-clear timer a previous test's enqueue may have left armed.
  clearProjectPanelIntent(store)
})

afterEach(() => {
  jest.useRealTimers()
})

describe('projectPanelIntentAtom (POO-430 U3)', () => {
  it('默认 null；enqueue 写入 {projectId, intent, nonce, enqueuedAt}', () => {
    expect(store.get(projectPanelIntentAtom)).toBeNull()
    enqueueProjectPanelIntent(store, 'pj-a', 'settings')
    const pending = store.get(projectPanelIntentAtom)
    expect(pending).toEqual({
      projectId: 'pj-a',
      intent: 'settings',
      nonce: expect.any(Number),
      enqueuedAt: expect.any(Number),
    })
    // The stamp is the enqueue instant (the TTL clock reads against it).
    expect(Math.abs(pending!.enqueuedAt - Date.now())).toBeLessThan(1_000)
  })

  it('重复 enqueue 同一 (projectId, intent) 也产生新 nonce（消费端可重复触发）', () => {
    enqueueProjectPanelIntent(store, 'pj-a', 'settings')
    const first = store.get(projectPanelIntentAtom)
    enqueueProjectPanelIntent(store, 'pj-a', 'settings')
    const second = store.get(projectPanelIntentAtom)
    expect(first).not.toBeNull()
    expect(second).not.toBeNull()
    expect(second?.nonce).toBeGreaterThan(first!.nonce)
  })

  it('consume 匹配 projectId+intent → 返回 true、读出并清 null（一次性）', () => {
    enqueueProjectPanelIntent(store, 'pj-a', 'settings')
    const pending = store.get(projectPanelIntentAtom)
    expect(consumeProjectPanelIntent(store, 'pj-a', 'settings')).toBe(true)
    expect(store.get(projectPanelIntentAtom)).toBeNull()
    // Exactly-once: a second consume has nothing to read.
    expect(consumeProjectPanelIntent(store, 'pj-a', 'settings')).toBe(false)
    expect(pending?.intent).toBe('settings')
  })

  it('consume 项目不匹配 → false 且不清空（别的项目 Tab 不得偷走意图）', () => {
    enqueueProjectPanelIntent(store, 'pj-a', 'settings')
    expect(consumeProjectPanelIntent(store, 'pj-b', 'settings')).toBe(false)
    expect(store.get(projectPanelIntentAtom)?.projectId).toBe('pj-a')
  })

  it('consume 意图不匹配 → false 且不清空（settings 意图不被 members 消费端吃掉）', () => {
    enqueueProjectPanelIntent(store, 'pj-a', 'settings')
    expect(consumeProjectPanelIntent(store, 'pj-a', 'members')).toBe(false)
    expect(store.get(projectPanelIntentAtom)?.intent).toBe('settings')
  })

  it('空原子 consume → false', () => {
    expect(consumeProjectPanelIntent(store, 'pj-a', 'settings')).toBe(false)
    expect(store.get(projectPanelIntentAtom)).toBeNull()
  })

  it('消费后再次 enqueue → 新一次 consume 仍成功（弹窗关后再点可再开）', () => {
    enqueueProjectPanelIntent(store, 'pj-a', 'members')
    expect(consumeProjectPanelIntent(store, 'pj-a', 'members')).toBe(true)
    expect(store.get(projectPanelIntentAtom)).toBeNull()
    enqueueProjectPanelIntent(store, 'pj-a', 'members')
    expect(consumeProjectPanelIntent(store, 'pj-a', 'members')).toBe(true)
  })
})

describe('POO-430 Fix-A（审查修复）— 意图 TTL（消费端丢弃过期残留）', () => {
  /** Installs a pending intent stamped `ageMs` in the past. */
  function installAgedIntent(ageMs: number): void {
    const expired: ProjectPanelIntent = {
      projectId: 'pj-stale',
      intent: 'settings',
      nonce: 1,
      enqueuedAt: Date.now() - ageMs,
    }
    store.set(projectPanelIntentAtom, expired)
  }

  it('新鲜意图（TTL 内）照常消费', () => {
    installAgedIntent(PROJECT_PANEL_INTENT_TTL_MS - 1_000)
    expect(consumeProjectPanelIntent(store, 'pj-stale', 'settings')).toBe(true)
    expect(store.get(projectPanelIntentAtom)).toBeNull()
  })

  it('过期意图（超过 10s）：consume 清 null 且返回 false，消费端不执行动作', () => {
    installAgedIntent(PROJECT_PANEL_INTENT_TTL_MS + 1)
    expect(consumeProjectPanelIntent(store, 'pj-stale', 'settings')).toBe(false)
    // Dropped, not left pending: no later visit to the project pops a panel.
    expect(store.get(projectPanelIntentAtom)).toBeNull()
  })

  it('过期意图对不匹配的消费者同样不残留（原样保留语义不变）', () => {
    installAgedIntent(PROJECT_PANEL_INTENT_TTL_MS + 1)
    expect(consumeProjectPanelIntent(store, 'pj-other', 'settings')).toBe(false)
    expect(store.get(projectPanelIntentAtom)).not.toBeNull()
  })

  it('clearProjectPanelIntent 清空任意待处理意图（进入中止路径的清理）', () => {
    enqueueProjectPanelIntent(store, 'pj-a', 'settings')
    expect(store.get(projectPanelIntentAtom)).not.toBeNull()
    clearProjectPanelIntent(store)
    expect(store.get(projectPanelIntentAtom)).toBeNull()
    // Idempotent.
    clearProjectPanelIntent(store)
    expect(store.get(projectPanelIntentAtom)).toBeNull()
  })
})

describe('POO-430 Fix-C — peek 不清空（消费端可重复命中）', () => {
  it('peek 匹配 projectId+intent → true 且原子不清空；连续两次 peek 同结果', () => {
    enqueueProjectPanelIntent(store, 'pj-a', 'settings')
    expect(peekProjectPanelIntent(store, 'pj-a', 'settings')).toBe(true)
    // Nothing was consumed: the atom keeps the intent for the next peek —
    // the landing remount re-runs its effect and re-opens the panel.
    expect(store.get(projectPanelIntentAtom)).toMatchObject({ projectId: 'pj-a', intent: 'settings' })
    expect(peekProjectPanelIntent(store, 'pj-a', 'settings')).toBe(true)
    expect(store.get(projectPanelIntentAtom)).not.toBeNull()
  })

  it('peek 项目不匹配 → false 且不清空（别的项目 Tab 不得动别人的意图）', () => {
    enqueueProjectPanelIntent(store, 'pj-a', 'settings')
    expect(peekProjectPanelIntent(store, 'pj-b', 'settings')).toBe(false)
    expect(store.get(projectPanelIntentAtom)?.projectId).toBe('pj-a')
  })

  it('peek 意图不匹配 → false 且不清空', () => {
    enqueueProjectPanelIntent(store, 'pj-a', 'settings')
    expect(peekProjectPanelIntent(store, 'pj-a', 'members')).toBe(false)
    expect(store.get(projectPanelIntentAtom)?.intent).toBe('settings')
  })

  it('空原子 peek → false 且原子仍为 null', () => {
    expect(peekProjectPanelIntent(store, 'pj-a', 'settings')).toBe(false)
    expect(store.get(projectPanelIntentAtom)).toBeNull()
  })

  it('peek TTL 过期的匹配意图 → false 且原子不动（清空交给自清定时器）', () => {
    const expired: ProjectPanelIntent = {
      projectId: 'pj-stale',
      intent: 'settings',
      nonce: 1,
      enqueuedAt: Date.now() - PROJECT_PANEL_INTENT_TTL_MS - 1,
    }
    store.set(projectPanelIntentAtom, expired)
    expect(peekProjectPanelIntent(store, 'pj-stale', 'settings')).toBe(false)
    // Peek is a read: it never mutates the atom either way.
    expect(store.get(projectPanelIntentAtom)).toEqual(expired)
  })

  it('TTL 边界内 peek 仍命中（enqueuedAt 距今 <10s）', () => {
    const fresh: ProjectPanelIntent = {
      projectId: 'pj-stale',
      intent: 'settings',
      nonce: 1,
      enqueuedAt: Date.now() - (PROJECT_PANEL_INTENT_TTL_MS - 1_000),
    }
    store.set(projectPanelIntentAtom, fresh)
    expect(peekProjectPanelIntent(store, 'pj-stale', 'settings')).toBe(true)
  })
})

describe('POO-430 Fix-C — enqueue 的 10s 定时自清（模块级时钟）', () => {
  it('enqueue 后推进 10s → 原子自清回 null（无论是否被 peek 过）', () => {
    jest.useFakeTimers()
    enqueueProjectPanelIntent(store, 'pj-a', 'settings')
    expect(store.get(projectPanelIntentAtom)).not.toBeNull()
    expect(peekProjectPanelIntent(store, 'pj-a', 'settings')).toBe(true)
    jest.advanceTimersByTime(PROJECT_PANEL_INTENT_TTL_MS)
    expect(store.get(projectPanelIntentAtom)).toBeNull()
    expect(peekProjectPanelIntent(store, 'pj-a', 'settings')).toBe(false)
  })

  it('TTL 内不误清：推进 10s-1ms 原子仍在', () => {
    jest.useFakeTimers()
    enqueueProjectPanelIntent(store, 'pj-a', 'settings')
    jest.advanceTimersByTime(PROJECT_PANEL_INTENT_TTL_MS - 1)
    expect(store.get(projectPanelIntentAtom)).not.toBeNull()
  })

  it('重复 enqueue 重置自清时钟（旧点击的 10s 不会清掉新点击的意图）', () => {
    jest.useFakeTimers()
    enqueueProjectPanelIntent(store, 'pj-a', 'settings')
    const first = store.get(projectPanelIntentAtom)
    jest.advanceTimersByTime(PROJECT_PANEL_INTENT_TTL_MS - 1_000)
    // The second click wins the FULL window: its enqueue re-armed the clock.
    enqueueProjectPanelIntent(store, 'pj-a', 'members')
    const second = store.get(projectPanelIntentAtom)
    expect(second?.nonce).toBeGreaterThan(first!.nonce)
    // Past the FIRST intent's original deadline (10s after the first enqueue)
    // — the old timer was reset, the new intent survives.
    jest.advanceTimersByTime(PROJECT_PANEL_INTENT_TTL_MS - 1_000)
    expect(store.get(projectPanelIntentAtom)).toMatchObject({ intent: 'members' })
    // 10s after the SECOND enqueue it retires.
    jest.advanceTimersByTime(2_000)
    expect(store.get(projectPanelIntentAtom)).toBeNull()
  })

  it('clearProjectPanelIntent 取消自清时钟（中止后不误清后来者的意图）', () => {
    jest.useFakeTimers()
    enqueueProjectPanelIntent(store, 'pj-a', 'settings')
    clearProjectPanelIntent(store)
    expect(store.get(projectPanelIntentAtom)).toBeNull()
    // Someone else writes an intent directly after the abort (e.g. a later
    // enqueue under a different code path): the CANCELLED clock must not
    // retire it early.
    const later: ProjectPanelIntent = {
      projectId: 'pj-b',
      intent: 'members',
      nonce: 999,
      enqueuedAt: Date.now(),
    }
    store.set(projectPanelIntentAtom, later)
    jest.advanceTimersByTime(PROJECT_PANEL_INTENT_TTL_MS + 5_000)
    expect(store.get(projectPanelIntentAtom)).toEqual(later)
  })
})
