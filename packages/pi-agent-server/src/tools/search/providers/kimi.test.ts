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
  it('builds the provider-native payload without recency', () => {
    const payload = buildKimiSearchPayload('bun test runner', 5);

    expect(payload).toEqual({ text_query: 'bun test runner', limit: 5, include_content: false });
    expect(payload.time_window).toBeUndefined();
  });

  it('adds the time_window start for each recency window', () => {
    setSystemTime(new Date('2026-12-23T10:00:00'));

    expect(buildKimiSearchPayload('q', 5, 'oneDay').time_window).toEqual({ start: '2026-12-22' });
    expect(buildKimiSearchPayload('q', 5, 'oneWeek').time_window).toEqual({ start: '2026-12-16' });
    expect(buildKimiSearchPayload('q', 5, 'oneMonth').time_window).toEqual({ start: '2026-11-23' });
    expect(buildKimiSearchPayload('q', 5, 'oneYear').time_window).toEqual({ start: '2025-12-23' });
  });

  it('keeps text_query untouched by recency (window is a separate field)', () => {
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
          authority: 88,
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
      authority: 88,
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

  it('ignores non-numeric authority values', () => {
    const item = parseKimiSearchItem({ url: 'https://example.com', authority: null });
    expect(item?.authority).toBeUndefined();
  });
});
