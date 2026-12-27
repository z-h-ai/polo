/**
 * OutboundLog unit tests (POO-513 U4):
 *   - every send is recorded (the renderer records per CHUNK — here we pin
 *     the archive semantics: multiple records with the same session all land);
 *   - per-platform cap of 200 — the oldest entries are evicted;
 *   - findByMessage returns the most recent match and null for unknown;
 *   - the log round-trips through <dir>/outbound-messages.json;
 *   - a failing write is swallowed (best-effort — the in-memory entries stay).
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { OUTBOUND_LOG_MAX_PER_PLATFORM, OutboundLog, type OutboundLogEntry } from '../outbound-log'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'outbound-log-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function entry(platform: 'wechat' | 'lark', messageId: string, sessionId = 'sess-A'): OutboundLogEntry {
  return { platform, messageId, sessionId, at: Date.now() }
}

describe('OutboundLog', () => {
  it('records every send per platform and reads them back for quote-reply lookup', () => {
    const log = new OutboundLog(dir)
    log.record(entry('wechat', 'srv-1'))
    log.record(entry('wechat', 'srv-2', 'sess-B'))
    // Same session, split into chunks: both chunks are archived.
    log.record(entry('wechat', 'srv-3-chunk-a', 'sess-C'))
    log.record(entry('wechat', 'srv-3-chunk-b', 'sess-C'))

    expect(log.findByMessage('wechat', 'srv-1')?.sessionId).toBe('sess-A')
    expect(log.findByMessage('wechat', 'srv-2')?.sessionId).toBe('sess-B')
    expect(log.findByMessage('wechat', 'srv-3-chunk-b')?.sessionId).toBe('sess-C')
    expect(log.findByMessage('wechat', 'unknown')).toBeNull()
    expect(log.findByMessage('lark', 'srv-1')).toBeNull()
  })

  it('returns the most recent match when ids repeat', () => {
    const log = new OutboundLog(dir)
    log.record(entry('lark', 'om-1', 'sess-old'))
    log.record(entry('lark', 'om-1', 'sess-new'))
    expect(log.findByMessage('lark', 'om-1')?.sessionId).toBe('sess-new')
  })

  it('caps at 200 entries per platform, evicting the oldest', () => {
    const log = new OutboundLog(dir)
    for (let i = 0; i < OUTBOUND_LOG_MAX_PER_PLATFORM + 20; i += 1) {
      log.record(entry('wechat', `srv-${i}`))
    }
    expect(log.list('wechat')).toHaveLength(OUTBOUND_LOG_MAX_PER_PLATFORM)
    expect(log.findByMessage('wechat', 'srv-0')).toBeNull()
    expect(log.findByMessage('wechat', 'srv-19')).toBeNull()
    expect(log.findByMessage('wechat', 'srv-20')).not.toBeNull()
    expect(log.findByMessage('wechat', `srv-${OUTBOUND_LOG_MAX_PER_PLATFORM + 19}`)).not.toBeNull()
  })

  it('round-trips through outbound-messages.json (a new instance sees prior records)', () => {
    const first = new OutboundLog(dir)
    first.record(entry('wechat', 'srv-1', 'sess-A'))
    first.record(entry('lark', 'om-1', 'sess-L'))

    expect(existsSync(join(dir, 'outbound-messages.json'))).toBe(true)
    const raw = JSON.parse(readFileSync(join(dir, 'outbound-messages.json'), 'utf-8')) as {
      platforms: Record<string, OutboundLogEntry[]>
    }
    expect(raw.platforms.wechat).toHaveLength(1)
    expect(raw.platforms.lark).toHaveLength(1)

    // Quote-reply routing reads from a FRESH instance (gateway construction).
    const second = new OutboundLog(dir)
    expect(second.findByMessage('wechat', 'srv-1')?.sessionId).toBe('sess-A')
    expect(second.findByMessage('lark', 'om-1')?.sessionId).toBe('sess-L')
  })

  it('a failing write is swallowed — recording still succeeds in memory', () => {
    // Make the directory read-only so writeFileSync fails.
    mkdirSync(dir, { recursive: true })
    chmodSync(dir, 0o500)
    try {
      const log = new OutboundLog(dir)
      // Record must not throw even though the write fails.
      expect(() => log.record(entry('wechat', 'srv-ro', 'sess-RO'))).not.toThrow()
      expect(log.findByMessage('wechat', 'srv-ro')?.sessionId).toBe('sess-RO')
    } finally {
      chmodSync(dir, 0o700)
    }
  })

  it('ignores malformed records and corrupt files', () => {
    const log = new OutboundLog(dir)
    log.record({ platform: 'wechat', messageId: '', sessionId: 'sess-A', at: 1 })
    log.record({ platform: 'wechat', messageId: 'srv-1', sessionId: '', at: 1 })
    expect(log.list('wechat')).toHaveLength(0)

    // A corrupt file degrades to empty (fresh instance).
    require('node:fs').writeFileSync(join(dir, 'outbound-messages.json'), '{not json')
    const fresh = new OutboundLog(dir)
    expect(fresh.list('wechat')).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// POO-495/514 V1 — findByTextPrefix (quote-by-text compat)
// ---------------------------------------------------------------------------

describe('OutboundLog — findByTextPrefix (POO-495/514 V1)', () => {
  it('resolves a reply by quoted text prefix, newest match wins', () => {
    const log = new OutboundLog(dir)
    log.record({ ...entry('wechat', 'srv-1', 'sess-A'), textPrefix: '先看这份周报的结论' })
    log.record({ ...entry('wechat', 'srv-2', 'sess-B'), textPrefix: '把部署清单发我' })

    // The WeCom reply frame carries the quoted text verbatim (often longer
    // than the archived prefix) → prefix match on the quoted text.
    expect(log.findByTextPrefix('wechat', '先看这份周报的结论：本周上线两件事')?.sessionId).toBe('sess-A')
    expect(log.findByTextPrefix('wechat', '把部署清单发我，谢谢')?.sessionId).toBe('sess-B')
  })

  it('returns the newest matching entry when several prefixes fit', () => {
    const log = new OutboundLog(dir)
    log.record({ ...entry('wechat', 'srv-old', 'sess-old'), textPrefix: '好' })
    log.record({ ...entry('wechat', 'srv-new', 'sess-new'), textPrefix: '好的' })
    expect(log.findByTextPrefix('wechat', '好的，收到')?.sessionId).toBe('sess-new')
  })

  it('old entries without textPrefix never match (pre-field compat)', () => {
    const log = new OutboundLog(dir)
    // A pre-V1 archive row: messageId+sessionId only.
    log.record(entry('wechat', 'srv-old', 'sess-old'))
    expect(log.findByTextPrefix('wechat', '先看这份周报的结论')).toBeNull()
    // …and it keeps coexisting with new prefixed entries.
    log.record({ ...entry('wechat', 'srv-new', 'sess-new'), textPrefix: '先看这份周报' })
    expect(log.findByTextPrefix('wechat', '先看这份周报的结论')?.sessionId).toBe('sess-new')
  })

  it('is safe on empty queries, unknown platforms, and non-matching text', () => {
    const log = new OutboundLog(dir)
    log.record({ ...entry('lark', 'om-1', 'sess-L'), textPrefix: '飞书里的前缀' })
    expect(log.findByTextPrefix('wechat', '飞书里的前缀')).toBeNull()
    expect(log.findByTextPrefix('lark', '完全不相干的文本')).toBeNull()
    expect(log.findByTextPrefix('lark', '')).toBeNull()
  })

  it('textPrefix round-trips through outbound-messages.json', () => {
    const first = new OutboundLog(dir)
    first.record({ ...entry('wechat', 'srv-1', 'sess-A'), textPrefix: '回看上次的结论' })

    const second = new OutboundLog(dir)
    expect(second.findByTextPrefix('wechat', '回看上次的结论和数字')?.sessionId).toBe('sess-A')
  })
})
