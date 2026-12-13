/**
 * POO-339 — the inline card's insert+send contract (send-message buttons,
 * data-table row actions, form submits): a click must insert the prompt AND
 * send it as the next user message. On v0.59.0 the submit rode the same tick
 * as the insert, so the composer's submit closure still read the pre-insert
 * (empty) value and was dropped as "no content" — the click only filled the
 * composer. The fix defers the submit by one macrotask
 * (dispatchGenUiInsertAndSubmit); these tests pin the SEQUENCING on the real
 * card renderers, plus the insert-only paths that must stay insert-only.
 *
 * Same harness as gen-ui-app-card-canvas-state.isolated.ts: happy-dom +
 * testing-library over the real module (real i18n via @polo-ai/shared, real
 * MarkdownDatatableBlock with the platform bridge stubbed to serve rows).
 * Run per-file: `bun test --isolate ./packages/ui/src/components/chat/__tests__/genui-card-insert-submit.isolated.ts`
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
if (typeof window === 'undefined') GlobalRegistrator.register()

const { i18n, setupI18n } = await import('@polo-ai/shared/i18n')
setupI18n()

const React = await import('react')
const { render, cleanup, act, fireEvent, screen, waitFor } = await import('@testing-library/react')
const {
  GenUICard,
  dispatchGenUiInsertAndSubmit,
  dispatchGenUiInsertText,
  dispatchGenUiSubmitInput,
} = await import('../GenUICard')
const { PlatformProvider } = await import('../../../context/PlatformContext')
const { I18nextProvider } = await import('react-i18next')

const SESSION = 'sess-insert-submit'

/** Record every insert/submit the card dispatches into the chat-input bridge. */
function recordBridgeEvents() {
  const inserts: Array<{ text?: string; sessionId?: string }> = []
  const submits: Array<{ sessionId?: string }> = []
  const onInsert = (event: Event) => inserts.push((event as CustomEvent).detail)
  const onSubmit = (event: Event) => submits.push((event as CustomEvent).detail)
  window.addEventListener('craft:insert-text', onInsert)
  window.addEventListener('craft:submit-input', onSubmit)
  return {
    inserts,
    submits,
    stop() {
      window.removeEventListener('craft:insert-text', onInsert)
      window.removeEventListener('craft:submit-input', onSubmit)
    },
  }
}

/** Drain macrotasks so the deferred craft:submit-input (setTimeout 0) fires. */
const flushTimers = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })

function renderCard(components: Parameters<typeof GenUICard>[0]['components'], options: { onReadFile?: (path: string) => Promise<string> } = {}) {
  return render(React.createElement(
    I18nextProvider as unknown as (props: { i18n: unknown; children?: React.ReactNode }) => React.ReactElement,
    { i18n },
    React.createElement(
      PlatformProvider as unknown as (props: { actions?: unknown; children?: React.ReactNode }) => React.ReactElement,
      { actions: options },
      React.createElement(GenUICard, { components, sessionId: SESSION }),
    ),
  ))
}

afterEach(() => {
  cleanup()
})

describe('dispatchGenUiInsertAndSubmit (POO-339 ordering, unit)', () => {
  it('inserts synchronously and defers the submit by one macrotask', async () => {
    const events = recordBridgeEvents()
    try {
      dispatchGenUiInsertAndSubmit('写周报', SESSION)
      // The insert rides the same tick…
      expect(events.inserts).toEqual([{ text: '写周报', sessionId: SESSION }])
      // …but the submit must NOT: a synchronous submit reads the pre-insert
      // (empty) composer and is dropped as "no content" (the v0.59.0 bug).
      expect(events.submits).toEqual([])
      await flushTimers()
      expect(events.submits).toEqual([{ sessionId: SESSION }])
    } finally {
      events.stop()
    }
  })

  it('the plain helpers keep their single-event semantics (untouched by POO-339)', () => {
    const events = recordBridgeEvents()
    try {
      dispatchGenUiInsertText('just fill', SESSION)
      expect(events.inserts).toEqual([{ text: 'just fill', sessionId: SESSION }])
      expect(events.submits).toEqual([])
      dispatchGenUiSubmitInput(SESSION)
      expect(events.submits).toEqual([{ sessionId: SESSION }])
      expect(events.inserts.length).toBe(1)
    } finally {
      events.stop()
    }
  })
})

describe('send-message action button (real ActionButtonsView)', () => {
  it('a send-message click inserts synchronously and submits after timers', async () => {
    const view = renderCard([{
      type: 'action-buttons',
      id: 'ab1',
      buttons: [{
        id: 'b1',
        label: 'Create order',
        style: 'primary',
        action: { kind: 'send-message', prompt: 'Create the replenishment order' },
      }],
    }])
    const events = recordBridgeEvents()
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Create order' }))
      expect(events.inserts).toEqual([{ text: 'Create the replenishment order', sessionId: SESSION }])
      expect(events.submits).toEqual([])
      await flushTimers()
      expect(events.submits).toEqual([{ sessionId: SESSION }])
      expect(events.inserts.length).toBe(1)
      expect(events.submits.length).toBe(1)
    } finally {
      events.stop()
      view.unmount()
    }
  })

  it('a fill-input click keeps insert-only semantics — no submit even after timers', async () => {
    const view = renderCard([{
      type: 'action-buttons',
      id: 'ab2',
      buttons: [{
        id: 'b2',
        label: 'Export',
        style: 'secondary',
        action: { kind: 'fill-input', text: 'Export as CSV' },
      }],
    }])
    const events = recordBridgeEvents()
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Export' }))
      expect(events.inserts).toEqual([{ text: 'Export as CSV', sessionId: SESSION }])
      expect(events.submits).toEqual([])
      await flushTimers()
      expect(events.submits).toEqual([])
    } finally {
      events.stop()
      view.unmount()
    }
  })
})

describe('data-table row action (real MarkdownDatatableBlock)', () => {
  it('a row-action click inserts the filled template and defers the submit; the detail drill-down stays insert-only', async () => {
    const view = renderCard([{
      type: 'data-table',
      id: 'dt1',
      columns: [{ key: 'region', label: 'Region', type: 'text' }],
      src: 'data/regions.json',
      rowAction: { label: 'Analyze', promptTemplate: 'Analyze {{region}} sales' },
      detailTemplate: 'Drill into {{region}}',
    }], {
      // Rows load from `src` through the platform bridge.
      onReadFile: async () => JSON.stringify({ rows: [{ region: 'North' }] }),
    })
    // Wait for the file-backed rows to land so the row buttons render.
    await waitFor(() => { expect(screen.getByRole('button', { name: 'Analyze' })).toBeTruthy() })

    const events = recordBridgeEvents()
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Analyze' }))
      expect(events.inserts).toEqual([{ text: 'Analyze North sales', sessionId: SESSION }])
      expect(events.submits).toEqual([])
      await flushTimers()
      expect(events.submits).toEqual([{ sessionId: SESSION }])
    } finally {
      events.stop()
    }

    // 「详情」drill-down: fill semantics — prefill the input, never auto-send.
    const detailEvents = recordBridgeEvents()
    try {
      fireEvent.click(screen.getByRole('button', { name: i18n.t('genui.dataTable.rowDetail') as string }))
      expect(detailEvents.inserts).toEqual([{ text: 'Drill into North', sessionId: SESSION }])
      await flushTimers()
      expect(detailEvents.submits).toEqual([])
    } finally {
      detailEvents.stop()
      view.unmount()
    }
  })
})

describe('form submit (real FormView)', () => {
  it('a submit inserts the trimmed JSON payload and defers the submit', async () => {
    const view = renderCard([{
      type: 'form',
      id: 'f1',
      title: 'Weekly report',
      fields: [
        { key: 'report', label: 'Report', type: 'text', required: true },
        { key: 'week', label: 'Week', type: 'number' },
      ],
    }])
    const events = recordBridgeEvents()
    try {
      // happy-dom does not surface wrapping-label association to
      // getByLabelText — query the two typed inputs directly.
      const textInput = document.querySelector<HTMLInputElement>('form input[type="text"]')
      const numberInput = document.querySelector<HTMLInputElement>('form input[type="number"]')
      expect(textInput).toBeTruthy()
      expect(numberInput).toBeTruthy()
      fireEvent.change(textInput!, { target: { value: '  周报内容  ' } })
      fireEvent.change(numberInput!, { target: { value: '3' } })
      fireEvent.click(screen.getByRole('button', { name: i18n.t('genui.form.submit') as string }))
      // Numbers serialize as JSON numbers; string values are trimmed.
      expect(events.inserts).toEqual([{
        text: JSON.stringify({ report: '周报内容', week: 3 }),
        sessionId: SESSION,
      }])
      expect(events.submits).toEqual([])
      await flushTimers()
      expect(events.submits).toEqual([{ sessionId: SESSION }])
    } finally {
      events.stop()
      view.unmount()
    }
  })
})
