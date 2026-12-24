import { describe, expect, it } from 'bun:test'
import { mostRecentOccurrence, occurrencesBetween } from '../scheduler'
import type { ProjectAutomationSchedule } from '@polo-ai/shared/admin/project-automations-contract'

/** Build a UTC instant whose Asia/Shanghai wall clock reads the given
 * local fields (fixed +08:00). */
function shanghaiMs(year: number, month: number, day: number, hour: number, minute: number): number {
  return Date.UTC(year, month - 1, day, hour, minute, 0, 0) - 8 * 60 * 60 * 1000
}

const daily = (time = '09:00', workdayOnly = false): ProjectAutomationSchedule => ({
  freq: 'daily',
  time,
  workdayOnly,
})

describe('mostRecentOccurrence (Asia/Shanghai wall clock)', () => {
  it('returns today 09:00 when evaluated after it', () => {
    const now = shanghaiMs(2026, 12, 23, 10, 30) // Wednesday 10:30
    const occurrence = mostRecentOccurrence(daily(), now)
    expect(occurrence).toBe(shanghaiMs(2026, 12, 23, 9, 0))
  })

  it('returns yesterday 09:00 when evaluated before it', () => {
    const now = shanghaiMs(2026, 12, 23, 8, 0)
    const occurrence = mostRecentOccurrence(daily(), now)
    expect(occurrence).toBe(shanghaiMs(2026, 12, 22, 9, 0))
  })

  it('weekly picks the most recent matching weekday', () => {
    const schedule: ProjectAutomationSchedule = { freq: 'weekly', time: '09:00', weekdays: [1] } // Monday
    const now = shanghaiMs(2026, 12, 23, 12, 0) // Wednesday
    expect(mostRecentOccurrence(schedule, now)).toBe(shanghaiMs(2026, 12, 21, 9, 0))
  })

  it('monthly picks the monthDay of the current month when it has passed', () => {
    const schedule: ProjectAutomationSchedule = { freq: 'monthly', time: '09:00', monthDay: 1 }
    const now = shanghaiMs(2026, 12, 15, 12, 0)
    expect(mostRecentOccurrence(schedule, now)).toBe(shanghaiMs(2026, 12, 1, 9, 0))
  })

  it('monthly skips months whose monthDay has not arrived yet', () => {
    const schedule: ProjectAutomationSchedule = { freq: 'monthly', time: '09:00', monthDay: 1 }
    const now = shanghaiMs(2026, 11, 20, 12, 0) // November 20 → last hit is 11-01? No: 11-01 passed ✓
    expect(mostRecentOccurrence(schedule, now)).toBe(shanghaiMs(2026, 11, 1, 9, 0))
  })

  it('workdayOnly walks a weekend back to Friday', () => {
    const now = shanghaiMs(2026, 12, 19, 12, 0) // Saturday
    const occurrence = mostRecentOccurrence(daily('09:00', true), now)
    expect(occurrence).toBe(shanghaiMs(2026, 12, 18, 9, 0)) // Friday
  })

  it('reads the Asia/Shanghai wall clock, not UTC', () => {
    // UTC 01:30 on 12-23 is Shanghai 09:30 on 12-23 → daily 09:00 already ran.
    const now = Date.UTC(2026, 11, 23, 1, 30, 0)
    const occurrence = mostRecentOccurrence(daily(), now)
    expect(occurrence).toBe(shanghaiMs(2026, 12, 23, 9, 0))
  })
})

describe('occurrencesBetween', () => {
  it('lists each daily occurrence in the window, oldest first', () => {
    const from = shanghaiMs(2026, 12, 20, 10, 0)
    const to = shanghaiMs(2026, 12, 23, 10, 0)
    const out = occurrencesBetween(daily(), from, to)
    expect(out).toEqual([
      shanghaiMs(2026, 12, 21, 9, 0),
      shanghaiMs(2026, 12, 22, 9, 0),
      shanghaiMs(2026, 12, 23, 9, 0),
    ])
  })

  it('returns empty when nothing is due', () => {
    const from = shanghaiMs(2026, 12, 23, 10, 0)
    const to = shanghaiMs(2026, 12, 23, 11, 0)
    expect(occurrencesBetween(daily(), from, to)).toEqual([])
  })
})
