import { beforeEach, describe, expect, it } from 'bun:test'
import { getDefaultStore } from 'jotai'
import {
  consumeProjectPanelIntent,
  enqueueProjectPanelIntent,
  projectPanelIntentAtom,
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
 *   still sees the intent (a sibling project tab must never steal it).
 */

const store = getDefaultStore()

beforeEach(() => {
  store.set(projectPanelIntentAtom, null)
})

describe('projectPanelIntentAtom (POO-430 U3)', () => {
  it('默认 null；enqueue 写入 {projectId, intent, nonce}', () => {
    expect(store.get(projectPanelIntentAtom)).toBeNull()
    enqueueProjectPanelIntent(store, 'pj-a', 'settings')
    expect(store.get(projectPanelIntentAtom)).toEqual({
      projectId: 'pj-a',
      intent: 'settings',
      nonce: expect.any(Number),
    })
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
