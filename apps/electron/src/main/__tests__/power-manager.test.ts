/**
 * POO-469 — power-manager blocker behavior.
 *
 * Mocks the electron powerSaveBlocker boundary and covers:
 * - the blocker type is 'prevent-app-suspension' (system keeps running for
 *   the tasks, the display may still turn off — replaces the old
 *   prevent-display-sleep tier);
 * - the gate semantics are unchanged: setting ON AND at least one active
 *   session → block; setting off or zero sessions → release;
 * - start/stop is idempotent across repeated onSessionStarted/Stopped calls
 *   (counted, never double-started, never negative);
 * - the setting can be toggled at runtime and is applied on the next state
 *   update; cleanup releases the blocker and resets the count.
 */

import { describe, it, expect, mock, beforeEach } from 'bun:test'

const blockerState = {
  started: [] as Array<'prevent-app-suspension' | 'prevent-display-sleep'>,
  stopped: [] as number[],
  nextId: 1,
  isStartedIds: new Set<number>(),
}

mock.module('electron', () => ({
  powerSaveBlocker: {
    start: (type: 'prevent-app-suspension' | 'prevent-display-sleep') => {
      const id = blockerState.nextId++
      blockerState.started.push(type)
      blockerState.isStartedIds.add(id)
      return id
    },
    stop: (id: number) => {
      blockerState.stopped.push(id)
      blockerState.isStartedIds.delete(id)
    },
    isStarted: (id: number) => blockerState.isStartedIds.has(id),
  },
}))

mock.module('../logger', () => ({
  mainLog: { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} },
  isDebugMode: false,
}))

const {
  onSessionStarted,
  onSessionStopped,
  setKeepAwakeSetting,
  getKeepAwakeSetting,
  isPowerBlockerActive,
  cleanup,
} = await import('../power-manager')

beforeEach(() => {
  cleanup()
  blockerState.started.length = 0
  blockerState.stopped.length = 0
  blockerState.nextId = 1
  blockerState.isStartedIds.clear()
  setKeepAwakeSetting(false)
})

describe('blocker type', () => {
  it('starts prevent-app-suspension while tasks run (display may sleep)', () => {
    setKeepAwakeSetting(true)
    onSessionStarted()

    expect(isPowerBlockerActive()).toBe(true)
    expect(blockerState.started).toEqual(['prevent-app-suspension'])
    expect(blockerState.started).not.toContain('prevent-display-sleep')
  })
})

describe('shouldBlock semantics', () => {
  it('does not block when the setting is off, even with running sessions', () => {
    setKeepAwakeSetting(false)
    onSessionStarted()
    expect(isPowerBlockerActive()).toBe(false)
    expect(blockerState.started).toEqual([])
  })

  it('does not block when the setting is on but no session runs', () => {
    setKeepAwakeSetting(true)
    expect(isPowerBlockerActive()).toBe(false)
  })

  it('releases when the last session stops (onSessionStopped)', () => {
    setKeepAwakeSetting(true)
    onSessionStarted()
    expect(isPowerBlockerActive()).toBe(true)

    onSessionStopped()
    expect(isPowerBlockerActive()).toBe(false)
    expect(blockerState.stopped).toHaveLength(1)
  })
})

describe('start/stop idempotence', () => {
  it('counts sessions: repeated starts keep one blocker, stops only release at zero', () => {
    setKeepAwakeSetting(true)
    onSessionStarted()
    onSessionStarted()
    onSessionStarted()
    expect(blockerState.started).toHaveLength(1)

    onSessionStopped()
    onSessionStopped()
    expect(isPowerBlockerActive()).toBe(true)

    onSessionStopped()
    expect(isPowerBlockerActive()).toBe(false)
  })

  it('never goes negative and stays released', () => {
    onSessionStopped()
    onSessionStopped()
    expect(isPowerBlockerActive()).toBe(false)

    setKeepAwakeSetting(true)
    expect(isPowerBlockerActive()).toBe(false)
  })

  it('stray extra stops do not drive the count negative', () => {
    setKeepAwakeSetting(true)
    onSessionStarted()
    // Two stops for one start — the count floors at zero.
    onSessionStopped()
    onSessionStopped()
    expect(isPowerBlockerActive()).toBe(false)

    // The next real session starts exactly one blocker (the first from the
    // pre-cleanup phase).
    onSessionStarted()
    expect(isPowerBlockerActive()).toBe(true)
    expect(blockerState.started).toEqual(['prevent-app-suspension', 'prevent-app-suspension'])
  })
})

describe('setting toggles at runtime', () => {
  it('applies a toggle on the next state update', () => {
    onSessionStarted()
    setKeepAwakeSetting(true)
    expect(isPowerBlockerActive()).toBe(true)

    setKeepAwakeSetting(false)
    expect(isPowerBlockerActive()).toBe(false)

    setKeepAwakeSetting(true)
    expect(isPowerBlockerActive()).toBe(true)
    expect(getKeepAwakeSetting()).toBe(true)
  })
})

describe('cleanup', () => {
  it('releases the blocker and resets the session count', () => {
    setKeepAwakeSetting(true)
    onSessionStarted()
    expect(isPowerBlockerActive()).toBe(true)

    cleanup()
    expect(isPowerBlockerActive()).toBe(false)
    // After cleanup the count is zero: a setting flip must not start a blocker.
    setKeepAwakeSetting(true)
    expect(isPowerBlockerActive()).toBe(false)
  })
})
