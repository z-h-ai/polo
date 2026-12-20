import { describe, expect, it } from 'bun:test'
import { getSystemTimezone, getTimezoneOptions } from '../timezone'

// POO-391 U1: option list behind the profile page's timezone select.

describe('getTimezoneOptions', () => {
  it('lists UTC first and includes canonical zones alphabetically after it', () => {
    const options = getTimezoneOptions()
    expect(options[0]).toBe('UTC')
    expect(options).toContain('Asia/Shanghai')
    const zones = options.slice(1)
    // Deduplicated
    expect(new Set(zones).size).toBe(zones.length)
    // Alphabetical
    expect([...zones].sort()).toEqual(zones)
  })

  it('appends a stored timezone the platform resolves but the list misses', () => {
    const base = getTimezoneOptions()
    // "PRC" is a valid legacy alias for Asia/Shanghai that the canonical
    // enumeration does not include
    expect(getTimezoneOptions('PRC')).toEqual([...base, 'PRC'])
  })

  it('never duplicates a stored value that is already listed', () => {
    const options = getTimezoneOptions('UTC')
    expect(options[0]).toBe('UTC')
    expect(options.filter((tz) => tz === 'UTC').length).toBe(1)
  })

  it('ignores a stored value the platform does not recognize', () => {
    const base = getTimezoneOptions()
    expect(getTimezoneOptions('Asia/Shanghia')).toEqual(base)
  })

  it('trims whitespace before matching the stored value', () => {
    const base = getTimezoneOptions()
    expect(getTimezoneOptions('  PRC  ')).toEqual([...base, 'PRC'])
  })
})

describe('getSystemTimezone', () => {
  it('resolves the platform timezone', () => {
    expect(getSystemTimezone()).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone)
  })
})
