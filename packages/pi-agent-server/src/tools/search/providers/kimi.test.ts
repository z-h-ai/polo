import { afterEach, describe, expect, it, setSystemTime } from 'bun:test';
import {
  KIMI_SEARCH_MODEL,
  buildKimiSearchPayload,
  parseKimiSearchItem,
  parseKimiSearchResponse,
} from './kimi.ts';

afterEach(() => {
  setSystemTime();
});

describe('buildKimiSearchPayload', () => {
  it('builds the provider-native payload with a 25s provider-side timeout', () => {
    const payload = buildKimiSearchPayload('bun test runner', 5);

    expect(payload).toEqual({ text_query: 'bun test runner', limit: 5, include_content: false, timeout_seconds: 25 });
    expect(payload.timeout_seconds).toBeLessThan(30); // client aborts at 30s
  });

  it('never sends a time window: the basic endpoint ignores time filtering (search_pro parameter)', () => {
    setSystemTime(new Date('2026-12-23T10:00:00'));

    for (const recency of ['oneDay', 'oneWeek', 'oneMonth', 'oneYear'] as const) {
      const payload = buildKimiSearchPayload('q', 5, recency);
      expect(payload).not.toHaveProperty('time_window');
      expect(JSON.stringify(payload)).not.toContain('time_window');
    }
  });

  it('keeps text_query untouched by recency (the window is not applied at all)', () => {
    setSystemTime(new Date('2026-12-23T10:00:00'));

    const payload = buildKimiSearchPayload('kimi docs', 3, 'oneMonth');

    expect(payload.text_query).toBe('kimi docs');
    expect(payload.limit).toBe(3);
    expect(payload.include_content).toBe(false);
  });

  it('exposes the managed pseudo-model name', () => {
    expect(KIMI_SEARCH_MODEL).toBe('kimi-web-search');
  });
});

describe('parseKimiSearchResponse', () => {
  it('maps summary/snippet into description and keeps enrichment fields', () => {
    const results = parseKimiSearchResponse({
      results: [
        {
          title: 'Moonshot docs',
          url: 'https://platform.moonshot.cn/docs',
          summary: 'Kimi API documentation.',
          date: '2026-12-05',
          siteName: 'platform.moonshot.cn',
        },
        {
          title: 'Second hit',
          url: 'https://example.com/two',
          snippet: 'Snippet fallback.',
          site_name: 'example.com',
        },
      ],
    });

    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({
      title: 'Moonshot docs',
      url: 'https://platform.moonshot.cn/docs',
      description: 'Kimi API documentation.',
      date: '2026-12-05',
      siteName: 'platform.moonshot.cn',
    });
    expect(results[1]?.description).toBe('Snippet fallback.');
    expect(results[1]?.siteName).toBe('example.com');
    expect(results[1]?.date).toBeUndefined();
  });

  it('drops rows without a URL and tolerates junk rows', () => {
    const results = parseKimiSearchResponse({
      data: [undefined, 42, { title: 'missing url' }, { url: 'https://example.com/only' }],
    });

    expect(results).toHaveLength(1);
    expect(results[0]).toEqual({
      title: 'https://example.com/only',
      url: 'https://example.com/only',
      description: '',
    });
  });

  it('returns no results for non-object or empty responses', () => {
    expect(parseKimiSearchResponse(null)).toEqual([]);
    expect(parseKimiSearchResponse([])).toEqual([]);
    expect(parseKimiSearchResponse({ results: [] })).toEqual([]);
  });

  it('never maps authority: the kimi channel does not define the field (no cross-channel passthrough)', () => {
    const item = parseKimiSearchItem({ url: 'https://example.com', authority: 4 });
    expect(item?.authority).toBeUndefined();
  });
});
