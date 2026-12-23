import { describe, expect, it, beforeAll } from 'bun:test'
import { handleStatus, handleInfo } from '../session'
import { setupI18n, i18n } from '@polo-ai/shared/i18n'
import type { SessionState, StatusEvent, InfoEvent } from '../../types'

// POO-479 unit 4 — the new fields ride the existing status/info events:
// status gains the 'continuing' phase (接着写), info gains the four turn-stop
// markers the transcript renders as the localized chat.turnStop.* copy.
// POO-479 unit 4 review (P2-2): the transcript status row never renders the
// worker's raw English string — the compacting row carries the localized
// chat.processing.compacting copy, and continuing lands NO transcript row at
// all (only the bottom ProcessingIndicator's localized line). The
// compaction_end cleanup conversion (role status + statusType compacting →
// the compaction_complete marker) keeps working.

beforeAll(() => {
  setupI18n()
  void i18n.changeLanguage('zh-Hans')
})

function makeState(): SessionState {
  return {
    session: {
      id: 'session-1',
      messages: [],
      lastMessageAt: Date.now(),
      isProcessing: true,
    } as any,
    streaming: null,
  }
}

describe('handleStatus carries the POO-479 phase (unit 4)', () => {
  it('continuing lands ONLY on the session status — no transcript row', () => {
    const event: StatusEvent = {
      type: 'status',
      sessionId: 'session-1',
      message: 'Continuing where it left off...',
      statusType: 'continuing',
    }
    const next = handleStatus(makeState(), event)

    // The bottom ProcessingIndicator still gets the localized phase...
    expect(next.state.session.currentStatus).toMatchObject({
      message: 'Continuing where it left off...',
      statusType: 'continuing',
    })
    // ...but the transcript grows NO row (the raw English line never renders).
    expect(next.state.session.messages).toHaveLength(0)
  })

  it('compacting lands a transcript row localized from statusType (never the raw worker string)', () => {
    const event: StatusEvent = {
      type: 'status',
      sessionId: 'session-1',
      message: 'Compacting context...',
      statusType: 'compacting',
    }
    const next = handleStatus(makeState(), event)
    expect(next.state.session.currentStatus?.statusType).toBe('compacting')
    const row = next.state.session.messages.find(m => m.role === 'status')
    expect(row?.statusType).toBe('compacting')
    // The localized copy — the English worker string must not leak into the
    // transcript (TC-BASE-02 只有这一行 / TC-BASE-15 中英文案都齐).
    expect(row?.content).toBe(i18n.t('chat.processing.compacting'))
    expect(row?.content).not.toBe('Compacting context...')
  })

  it('verifying lands ONLY on the session status — no transcript row (POO-481 U7, PLAN-08)', () => {
    const event: StatusEvent = {
      type: 'status',
      sessionId: 'session-1',
      message: 'Verifying whether everything was done...',
      statusType: 'verifying',
    }
    const next = handleStatus(makeState(), event)

    // The bottom ProcessingIndicator renders chat.processing.verifying from
    // the stored phase...
    expect(next.state.session.currentStatus).toMatchObject({
      message: 'Verifying whether everything was done...',
      statusType: 'verifying',
    })
    // ...and the transcript grows NO row — 无多余转录行.
    expect(next.state.session.messages).toHaveLength(0)
  })

  it('the compaction_end cleanup still converts the compacting row (statusType kept)', () => {
    const statusNext = handleStatus(makeState(), {
      type: 'status',
      sessionId: 'session-1',
      message: 'Compacting context...',
      statusType: 'compacting',
    })
    const infoNext = handleInfo(statusNext.state, {
      type: 'info',
      sessionId: 'session-1',
      message: 'Compacted context to fit within limits',
      statusType: 'compaction_complete',
    })
    // The localized compacting row is upgraded to the compaction_complete marker.
    const converted = infoNext.state.session.messages.find(m => m.statusType === 'compaction_complete')
    expect(converted).toBeDefined()
    expect(converted!.role).toBe('info')
    expect(infoNext.state.session.currentStatus).toBeUndefined()
  })
})

describe('handleInfo carries the POO-479 stop markers (unit 4)', () => {
  it.each([
    ['no_response'],
    ['turn_incomplete'],
    ['turn_stalled'],
    ['compaction_failed'],
    // POO-481 U7: the plan_no_progress note joins the same marker family.
    ['plan_no_progress'],
  ] as const)('%s lands on the appended info message', (statusType) => {
    const event: InfoEvent = {
      type: 'info',
      sessionId: 'session-1',
      message: 'stored fallback content',
      statusType,
      timestamp: 1234,
    }
    const next = handleInfo(makeState(), event)
    const infoMessage = next.state.session.messages.at(-1)
    expect(infoMessage?.role).toBe('info')
    expect(infoMessage?.content).toBe('stored fallback content')
    expect(infoMessage?.statusType).toBe(statusType)
    expect(infoMessage?.timestamp).toBe(1234)
  })

  it('plain infos stay untyped', () => {
    const event: InfoEvent = { type: 'info', sessionId: 'session-1', message: 'notice' }
    const next = handleInfo(makeState(), event)
    expect(next.state.session.messages.at(-1)?.statusType).toBeUndefined()
  })

  it('plan_no_progress carries planRemaining onto the stored message (the note\'s second line)', () => {
    const event: InfoEvent = {
      type: 'info',
      sessionId: 'session-1',
      message: 'stored fallback content',
      statusType: 'plan_no_progress',
      timestamp: 1234,
      planRemaining: 3,
    }
    const next = handleInfo(makeState(), event)
    const infoMessage = next.state.session.messages.at(-1)
    expect(infoMessage?.statusType).toBe('plan_no_progress')
    expect(infoMessage?.planRemaining).toBe(3)
  })

  it('plan_completed carries the planSummary snapshot onto the stored message (the fold)', () => {
    const planSummary = {
      total: 3,
      items: [
        { content: '第一步', status: 'completed' as const },
        { content: '第二步', status: 'completed' as const },
        { content: '第三步', status: 'completed' as const },
      ],
      trace: [{ kind: 'continue' as const, done: 2 }],
    }
    const event: InfoEvent = {
      type: 'info',
      sessionId: 'session-1',
      message: '已完成 3 步',
      statusType: 'plan_completed',
      timestamp: 1234,
      planSummary,
    }
    const next = handleInfo(makeState(), event)
    const infoMessage = next.state.session.messages.at(-1)
    expect(infoMessage?.statusType).toBe('plan_completed')
    expect(infoMessage?.planSummary).toEqual(planSummary)
  })

  it('plan infos WITHOUT the payloads keep the Message fields unset', () => {
    const event: InfoEvent = {
      type: 'info',
      sessionId: 'session-1',
      message: 'stored fallback content',
      statusType: 'plan_no_progress',
    }
    const next = handleInfo(makeState(), event)
    const infoMessage = next.state.session.messages.at(-1)
    expect(infoMessage?.planRemaining).toBeUndefined()
    expect(infoMessage?.planSummary).toBeUndefined()
  })
})
