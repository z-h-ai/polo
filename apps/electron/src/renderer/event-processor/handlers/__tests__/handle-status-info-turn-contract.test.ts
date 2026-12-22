import { describe, expect, it } from 'bun:test'
import { handleStatus, handleInfo } from '../session'
import type { SessionState, StatusEvent, InfoEvent } from '../../types'

// POO-479 unit 4 — the new fields ride the existing status/info events:
// status gains the 'continuing' phase (接着写), info gains the four turn-stop
// markers the transcript renders as the localized chat.turnStop.* copy. The
// handlers must pass both through verbatim — the transcript decides the
// rendering from the machine statusType, never from the stored content.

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
  it('continuing lands on the session status AND the transient status message', () => {
    const event: StatusEvent = {
      type: 'status',
      sessionId: 'session-1',
      message: 'Continuing where it left off...',
      statusType: 'continuing',
    }
    const next = handleStatus(makeState(), event)

    expect(next.state.session.currentStatus).toMatchObject({
      message: 'Continuing where it left off...',
      statusType: 'continuing',
    })
    const statusMessage = next.state.session.messages.find(m => m.role === 'status')
    expect(statusMessage?.statusType).toBe('continuing')
  })

  it('compacting is unchanged', () => {
    const event: StatusEvent = {
      type: 'status',
      sessionId: 'session-1',
      message: 'Compacting context...',
      statusType: 'compacting',
    }
    const next = handleStatus(makeState(), event)
    expect(next.state.session.currentStatus?.statusType).toBe('compacting')
  })
})

describe('handleInfo carries the POO-479 stop markers (unit 4)', () => {
  it.each([
    ['no_response'],
    ['turn_incomplete'],
    ['turn_stalled'],
    ['compaction_failed'],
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
})
