import { beforeEach, describe, expect, it } from 'bun:test'
import { getDefaultStore } from 'jotai'
import {
  PROJECT_PANEL_INTENT_TTL_MS,
  clearProjectPanelIntent,
  consumeProjectPanelIntent,
  enqueueProjectPanelIntent,
  projectPanelIntentAtom,
  type ProjectPanelIntent,
} from '../project-panel-intents'

/**
 * POO-430 U3 — the panel-intent atom's contract, at the store layer:
 *
 * - default null; every enqueue writes a NEW nonce (even for a repeated
 *   (projectId, intent) pair) so a consumer's effect re-fires;
 * - consume matches projectId+intent, reads the intent OUT and clears the
 *   atom (exactly-once);
 * - a mismatched consume (another project, another panel, or an empty atom)
 *   returns false and leaves the atom untouched — the rightful consumer
 *   still sees the intent (a sibling project tab must never steal it);
 * - POO-430 Fix-A (review): every intent carries `enqueuedAt`, and a consume
 *   of a TTL-expired intent DROPS it (atom cleared, false returned) — an
 *   intent whose entry landed with no mounted consumer must never pop a
 *   panel on some later visit to that project.
 */

const store = getDefaultStore()

beforeEach(() => {
  store.set(projectPanelIntentAtom, null)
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
