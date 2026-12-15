import { afterEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { setupI18n } from '@polo-ai/shared/i18n'
import * as React from 'react'

/**
 * POO-261 C5 — the fact-entry deposit round-trip behind the distillation
 * checklist, in isolation: each confirmed suggestion becomes ONE fact entry
 * through `pcCreateEntry` (no .md, no upload, no confirm RPC), the source
 * carries the conversation title, entries flow serially in input order, a
 * failing row never stops the queue (a retry re-sends only what the card
 * hands back), the deposit fails closed without a scope, and the open-time
 * related precheck maps the wire answer, degrades to a rejection on failure
 * or timeout, and never throws for the queue itself.
 */

// Guarded like the other *.isolated.ts files: register only when no window
// exists yet, so sibling isolated files in the same bun process are not hit
// by a second global registration.
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

const { cleanup, render } = await import('@testing-library/react')
const { createElement } = await import('react')
const { I18nextProvider } = await import('react-i18next')
const { i18n } = await import('@polo-ai/shared/i18n')
const { useDistillEntries, PC_DISTILL_RELATED_TIMEOUT_MS } = await import('../useDistillEntries')

const SCOPE = { workspaceId: 'ws-pc', productSpaceId: 'ps-1', projectId: 'pj-1' }

interface Harness {
  controller: ReturnType<typeof useDistillEntries>
  created: Array<{ title: string; body: string; source: unknown }>
  relatedCalls: Array<{ title: string; body: string }>
  entryFetches: string[]
  createScripts: Record<string, Array<'ok' | Error>>
  relatedAnswer: Array<{ entryId: string; title: string; snippet: string; score: number | null }> | Error | 'hang'
  entryAnswer: Record<string, { title: string; body: string }>
}

function mountHarness(input: { scope?: typeof SCOPE | null; sessionTitle?: string | null; relatedTimeoutMs?: number } = {}): Harness {
  const harness: Harness = {
    controller: null as never,
    created: [],
    relatedCalls: [],
    entryFetches: [],
    createScripts: {},
    relatedAnswer: [],
    entryAnswer: {},
  }
  function Harness() {
    harness.controller = useDistillEntries({
      scope: input.scope === undefined ? SCOPE : input.scope,
      sessionTitle: input.sessionTitle === undefined ? '部署复盘会' : input.sessionTitle,
      relatedTimeoutMs: input.relatedTimeoutMs,
    })
    return null
  }
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      pcCreateEntry: async (rpc: { input: { title: string; body: string; source: unknown } }) => {
        harness.created.push({ title: rpc.input.title, body: rpc.input.body, source: rpc.input.source })
        const script = harness.createScripts[rpc.input.title]
        // Answers in order for THIS title; the last answer repeats; no
        // script means always ok.
        const attempt = harness.created.filter(c => c.title === rpc.input.title).length - 1
        const answer = script ? script[Math.min(attempt, script.length - 1)] : 'ok'
        if (answer instanceof Error) throw answer
        return { entry: { id: `entry-${rpc.input.title}`, title: rpc.input.title, body: rpc.input.body, source: rpc.input.source, status: 'active', revision: 1, version: 1 } }
      },
      pcRelatedEntries: async (rpc: { input: { title: string; body: string } }) => {
        harness.relatedCalls.push({ title: rpc.input.title, body: rpc.input.body })
        if (harness.relatedAnswer instanceof Error) throw harness.relatedAnswer
        if (harness.relatedAnswer === 'hang') {
          await new Promise(() => {}) // never settles — the timeout must win
        }
        return { related: harness.relatedAnswer }
      },
      pcGetEntry: async (rpc: { entryId: string }) => {
        harness.entryFetches.push(rpc.entryId)
        const entry = harness.entryAnswer[rpc.entryId]
        if (!entry) throw Object.assign(new Error('wire'), { code: 'pc_not_found' })
        return { entry: { id: rpc.entryId, title: entry.title, body: entry.body, source: null, status: 'active', revision: 1, version: 1 } }
      },
    },
  })
  render(createElement(I18nextProvider, { i18n }, createElement(Harness)))
  return harness
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
async function until(predicate: () => boolean, maxTicks = 200): Promise<void> {
  for (let tick = 0; tick < maxTicks; tick++) {
    if (predicate()) return
    await flush()
  }
  throw new Error('condition not reached')
}

afterEach(cleanup)

const ENTRY_BASE = { id: 's1', title: '部署 SOP', body: '# SOP\n1. 构建' }

describe('useDistillEntries (POO-261 C5)', () => {
  it('creates one fact entry per suggestion, serially in input order, with the session-title source', async () => {
    const harness = mountHarness()
    const outcomes = await harness.controller.confirm([
      { ...ENTRY_BASE },
      { id: 's2', title: '结论', body: '采用 B 计划' },
    ])
    expect(outcomes.map(o => `${o.id}:${o.status}`)).toEqual(['s1:success', 's2:success'])
    expect(harness.created.map(c => c.title)).toEqual(['部署 SOP', '结论'])
    expect(harness.created[0]?.body).toContain('# SOP')
    // The provenance rides the structured source — no note, no tag list.
    expect(harness.created[0]?.source).toEqual({ kind: 'session', title: '部署复盘会' })
  })

  it('keeps going after a failing entry and a retry re-sends ONLY the failures', async () => {
    const harness = mountHarness()
    harness.createScripts['部署 SOP'] = [Object.assign(new Error('wire'), { code: 'pc_service_unavailable' }), 'ok']
    const firstRound = await harness.controller.confirm([
      { ...ENTRY_BASE },
      { id: 's2', title: '结论', body: '采用 B 计划' },
    ])
    expect(firstRound).toEqual([
      // POO-383 U5: pc_service_unavailable rides the class copy now.
      { id: 's1', status: 'failed', errorKey: 'projectContext.failure.serviceUnavailable.message', errorDetail: 'wire' },
      { id: 's2', status: 'success' },
    ])
    // The failure never re-ordered the queue — 结论 created exactly once.
    expect(harness.created.map(c => c.title)).toEqual(['部署 SOP', '结论'])

    // The card hands back only the failed row; the retry re-sends exactly it.
    const secondRound = await harness.controller.confirm([{ ...ENTRY_BASE }])
    expect(secondRound).toEqual([{ id: 's1', status: 'success' }])
    expect(harness.created.map(c => c.title)).toEqual(['部署 SOP', '结论', '部署 SOP'])
    expect(harness.created[2]?.source).toEqual({ kind: 'session', title: '部署复盘会' })
  })

  it('maps entry-specific pc_* codes through the facts table', async () => {
    const harness = mountHarness()
    harness.createScripts['部署 SOP'] = [Object.assign(new Error('wire'), { code: 'pc_validation_failed' })]
    const outcomes = await harness.controller.confirm([{ ...ENTRY_BASE }])
    // Not in the entry-specific layer → the converged classifier decides
    // (pc_validation_failed matches no rule → the unknown-class copy).
    expect(outcomes[0]?.status).toBe('failed')
    expect(outcomes[0]?.errorKey).toBe('projectContext.failure.unknown.message')
  })

  it('sends a null source title when the session has no title', async () => {
    const harness = mountHarness({ sessionTitle: null })
    await harness.controller.confirm([{ ...ENTRY_BASE }])
    await until(() => harness.created.length === 1)
    expect(harness.created[0]?.source).toEqual({ kind: 'session', title: null })
  })

  it('fails closed without a scope — every entry reports the same honest outcome', async () => {
    const harness = mountHarness({ scope: null })
    const outcomes = await harness.controller.confirm([
      { ...ENTRY_BASE },
      { id: 's2', title: 'b', body: 'y' },
    ])
    expect(outcomes).toEqual([
      { id: 's1', status: 'failed', errorKey: 'projectContext.errors.libraryNotReady' },
      { id: 's2', status: 'failed', errorKey: 'projectContext.errors.libraryNotReady' },
    ])
    expect(harness.created).toEqual([])
  })

  it('answers the related precheck with count + items and serves the comparison full text', async () => {
    const harness = mountHarness()
    harness.relatedAnswer = [
      { entryId: 'e-a', title: '旧版部署 SOP', snippet: '旧的构建步骤', score: 0.9 },
      { entryId: 'e-b', title: '发布清单', snippet: '发布前检查', score: 0.4 },
    ]
    harness.entryAnswer['e-a'] = { title: '旧版部署 SOP', body: '旧 SOP 全文' }
    const summary = await harness.controller.loadRelated({ ...ENTRY_BASE })
    expect(summary).toEqual({
      count: 2,
      items: [
        { entryId: 'e-a', title: '旧版部署 SOP', snippet: '旧的构建步骤' },
        { entryId: 'e-b', title: '发布清单', snippet: '发布前检查' },
      ],
    })
    expect(harness.relatedCalls).toEqual([{ title: '部署 SOP', body: '# SOP\n1. 构建' }])

    const entry = await harness.controller.loadEntry('e-a')
    expect(entry).toEqual({ title: '旧版部署 SOP', body: '旧 SOP 全文' })
    expect(harness.entryFetches).toEqual(['e-a'])
  })

  it('runs the prechecks for separate suggestions concurrently', async () => {
    const harness = mountHarness()
    harness.relatedAnswer = [{ entryId: 'e-a', title: 'x', snippet: '', score: null }]
    const [a, b] = await Promise.all([
      harness.controller.loadRelated({ ...ENTRY_BASE }),
      harness.controller.loadRelated({ id: 's2', title: '结论', body: '采用 B 计划' }),
    ])
    expect(a.count).toBe(1)
    expect(b.count).toBe(1)
    expect(harness.relatedCalls.length).toBe(2)
    expect(harness.relatedCalls.map(c => c.title).sort()).toEqual(['结论', '部署 SOP'])
  })

  it('caches a answered precheck per (project, title, body) — a repeat question never re-rides the wire (F2)', async () => {
    const harness = mountHarness()
    harness.relatedAnswer = [{ entryId: 'e-a', title: 'x', snippet: '', score: null }]
    const first = await harness.controller.loadRelated({ ...ENTRY_BASE })
    // Same question again (a parent re-render re-firing the card's precheck)
    // is served from the cache — pcRelatedEntries is sent exactly once.
    const second = await harness.controller.loadRelated({ id: 's1-copy', title: ENTRY_BASE.title, body: ENTRY_BASE.body })
    expect(second).toEqual(first)
    expect(harness.relatedCalls.length).toBe(1)
    // A DIFFERENT question still rides the wire.
    await harness.controller.loadRelated({ id: 's2', title: '结论', body: '采用 B 计划' })
    expect(harness.relatedCalls.length).toBe(2)
  })

  it('does not cache a FAILED precheck — the retry rides the wire again', async () => {
    const harness = mountHarness()
    harness.relatedAnswer = new Error('wire')
    await expect(harness.controller.loadRelated({ ...ENTRY_BASE })).rejects.toThrow('wire')
    harness.relatedAnswer = [{ entryId: 'e-a', title: 'x', snippet: '', score: null }]
    const retry = await harness.controller.loadRelated({ ...ENTRY_BASE })
    expect(retry.count).toBe(1)
    expect(harness.relatedCalls.length).toBe(2)
  })

  it('rejects the precheck on failure and on timeout — never blocking the queue', async () => {
    const harness = mountHarness({ relatedTimeoutMs: 20 })
    expect(PC_DISTILL_RELATED_TIMEOUT_MS).toBeGreaterThan(0)

    harness.relatedAnswer = new Error('wire')
    await expect(harness.controller.loadRelated({ ...ENTRY_BASE })).rejects.toThrow('wire')

    harness.relatedAnswer = 'hang'
    await expect(harness.controller.loadRelated({ ...ENTRY_BASE })).rejects.toThrow('pc_related_timeout')

    // The deposit path never touched the precheck failures.
    expect(harness.created).toEqual([])
  })

  it('fails the precheck closed without a scope', async () => {
    const harness = mountHarness({ scope: null })
    await expect(harness.controller.loadRelated({ ...ENTRY_BASE })).rejects.toThrow('pc_library_not_ready')
    await expect(harness.controller.loadEntry('e-a')).rejects.toThrow('pc_library_not_ready')
    expect(harness.relatedCalls).toEqual([])
  })
})
