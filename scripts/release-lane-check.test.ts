import { describe, expect, it } from 'bun:test'
import {
  evaluateReleaseLane,
  parseLaneSha,
  type ReleaseLaneVerdict,
} from './release-lane-check'

const commit = 'a'.repeat(40)
const otherCommit = 'b'.repeat(40)

function verdict(input: { laneSha: string; commit: string; tag: string }): ReleaseLaneVerdict {
  return evaluateReleaseLane(input)
}

describe('evaluateReleaseLane', () => {
  it('fails when the lane ref is missing (not an issued number)', () => {
    const result = verdict({ laneSha: '', commit, tag: 'v1.2.3' })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe('lane-missing')
      expect(result.message).toContain('refs/release/lane 不存在')
      expect(result.message).toContain('不是发号器发出的号')
      expect(result.message).toContain('v1.2.3')
    }
  })

  it('fails when the lane points at another commit (not an issued number)', () => {
    const result = verdict({ laneSha: otherCommit, commit, tag: 'v1.2.3' })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe('commit-mismatch')
      expect(result.message).toContain(otherCommit)
      expect(result.message).toContain(commit)
      expect(result.message).toContain('不是发号器发出的号')
    }
  })

  it('passes when the lane exists and points at the tagged commit', () => {
    const result = verdict({ laneSha: commit, commit, tag: 'v1.2.3' })
    expect(result).toEqual({ ok: true, tag: 'v1.2.3', commit, laneSha: commit })
  })

  it('fails closed on malformed commit or lane SHAs', () => {
    expect(() => verdict({ laneSha: commit, commit: 'not-a-sha', tag: 'v1.2.3' })).toThrow()
    expect(() => verdict({ laneSha: 'garbage', commit, tag: 'v1.2.3' })).toThrow()
  })
})

describe('parseLaneSha', () => {
  it('returns an empty string when ls-remote output is empty (ref absent)', () => {
    expect(parseLaneSha('')).toBe('')
    expect(parseLaneSha('\n')).toBe('')
  })

  it('extracts the SHA from a normal ls-remote line', () => {
    expect(parseLaneSha(`${commit}\trefs/release/lane\n`)).toBe(commit)
    expect(parseLaneSha(`  ${commit} refs/release/lane  \n`)).toBe(commit)
  })

  it('throws on unparseable ls-remote output (fail closed)', () => {
    expect(() => parseLaneSha('not-a-sha\trefs/release/lane\n')).toThrow('读不到')
  })
})
