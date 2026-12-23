import { afterEach, describe, expect, it, setSystemTime } from 'bun:test';
import {
  DEEPSEEK_SEARCH_MODEL,
  buildDeepSeekSearchPayload,
  parseDeepSeekSearchItem,
  parseDeepSeekSearchResponse,
  recencyCutoffDate,
} from './deepseek.ts';

afterEach(() => {
  setSystemTime();
});

describe('recencyCutoffDate', () => {
  it('maps oneDay to the previous calendar day', () => {
    expect(recencyCutoffDate('oneDay', new Date('2026-12-23T10:00:00'))).toBe('2026-12-22');
  });

  it('maps oneWeek to seven days earlier', () => {
    expect(recencyCutoffDate('oneWeek', new Date('2026-12-23T10:00:00'))).toBe('2026-12-16');
  });

  it('maps oneMonth to the previous calendar month, clamping to the month end on overflow days', () => {
    // POO-488 review P2-3: Mar 31 clamps to Feb's last day (2026 is not a leap year).
    expect(recencyCutoffDate('oneMonth', new Date('2026-03-31T10:00:00'))).toBe('2026-02-28');
    expect(recencyCutoffDate('oneMonth', new Date('2026-12-23T10:00:00'))).toBe('2026-11-23');
    // Ordinary days keep their day-of-month anchor.
    expect(recencyCutoffDate('oneMonth', new Date('2026-05-31T10:00:00'))).toBe('2026-04-30');
    // Year boundary: January anchors into the previous December.
    expect(recencyCutoffDate('oneMonth', new Date('2027-01-31T10:00:00'))).toBe('2026-12-31');
  });

  it('maps oneYear to the previous calendar year', () => {
    expect(recencyCutoffDate('oneYear', new Date('2026-12-23T10:00:00'))).toBe('2025-12-23');
  });

  it('handles month rollover with zero-padded output', () => {
    expect(recencyCutoffDate('oneDay', new Date('2026-03-01T10:00:00'))).toBe('2026-02-28');
  });
});

describe('buildDeepSeekSearchPayload', () => {
  it('builds the provider-native payload without recency', () => {
    setSystemTime(new Date('2026-12-23T10:00:00'));

    const payload = buildDeepSeekSearchPayload('bun test runner', 5);

    expect(payload).toEqual({ query: 'bun test runner', count: 5, need_content: false });
  });

  it('appends the after: operator for each recency window', () => {
    setSystemTime(new Date('2026-12-23T10:00:00'));

    expect(buildDeepSeekSearchPayload('bun release notes', 5, 'oneDay').query).toBe('bun release notes after:2026-12-22');
    expect(buildDeepSeekSearchPayload('q', 3, 'oneWeek').query).toBe('q after:2026-12-16');
    expect(buildDeepSeekSearchPayload('q', 3, 'oneMonth').query).toBe('q after:2026-11-23');
    expect(buildDeepSeekSearchPayload('q', 3, 'oneYear').query).toBe('q after:2025-12-23');
  });

  it('keeps count and need_content stable with recency', () => {
    setSystemTime(new Date('2026-12-23T10:00:00'));

    const payload = buildDeepSeekSearchPayload('q', 7, 'oneWeek');

    expect(payload.count).toBe(7);
    expect(payload.need_content).toBe(false);
  });

  it('exposes the managed pseudo-model name', () => {
    expect(DEEPSEEK_SEARCH_MODEL).toBe('deepseek-web-search');
  });
});

describe('parseDeepSeekSearchResponse', () => {
  it('maps summary/snippet into description and keeps enrichment fields', () => {
    const results = parseDeepSeekSearchResponse({
      data: [
        {
          title: 'Bun 1.2 release',
          url: 'https://bun.sh/blog/bun-v1.2',
          summary: 'Bun 1.2 adds node compatibility.',
          date: '2026-12-01',
          authority: 3,
          siteName: 'bun.sh',
        },
        {
          title: 'Second hit',
          url: 'https://example.com/two',
          snippet: 'Snippet description fallback.',
          date: '2026-11-20',
          site_name: 'example.com',
        },
      ],
    });

    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({
      title: 'Bun 1.2 release',
      url: 'https://bun.sh/blog/bun-v1.2',
      description: 'Bun 1.2 adds node compatibility.',
      date: '2026-12-01',
      authority: 3,
      siteName: 'bun.sh',
    });
    expect(results[1]?.description).toBe('Snippet description fallback.');
    expect(results[1]?.siteName).toBe('example.com');
    expect(results[1]?.authority).toBeUndefined();
  });

  it('reads results from the supported container keys', () => {
    for (const container of ['data', 'results', 'search_results', 'result', 'items']) {
      const results = parseDeepSeekSearchResponse({
        [container]: [{ title: 'T', url: 'https://example.com/a', summary: 'S' }],
      });
      expect(results).toHaveLength(1);
      expect(results[0]?.url).toBe('https://example.com/a');
    }
  });

  it('drops rows without a URL and tolerates junk rows', () => {
    const results = parseDeepSeekSearchResponse({
      data: [
        null,
        'junk',
        { title: 'no url here', summary: 'ignored' },
        { url: 'https://example.com/only-url' },
      ],
    });

    expect(results).toHaveLength(1);
    expect(results[0]).toEqual({
      title: 'https://example.com/only-url',
      url: 'https://example.com/only-url',
      description: '',
    });
  });

  it('returns no results for non-object or empty responses', () => {
    expect(parseDeepSeekSearchResponse(null)).toEqual([]);
    expect(parseDeepSeekSearchResponse('nope')).toEqual([]);
    expect(parseDeepSeekSearchResponse({ data: [] })).toEqual([]);
    expect(parseDeepSeekSearchResponse({ unrelated: true })).toEqual([]);
  });

  it('ignores non-numeric authority values (DeepSeek reports integer levels 0-4)', () => {
    const item = parseDeepSeekSearchItem({ url: 'https://example.com', authority: 'high' });
    expect(item?.authority).toBeUndefined();
  });
});
