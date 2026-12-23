import { describe, expect, it } from 'bun:test';
import { createSearchTool } from './create-search-tool.ts';
import type { WebSearchProvider } from './types.ts';

describe('createSearchTool', () => {
  it('keeps canonical tool identity', () => {
    const provider: WebSearchProvider = {
      name: 'Mock',
      async search() {
        return { results: [] };
      },
    };

    const tool = createSearchTool(provider);

    expect(tool.name).toBe('web_search');
    expect(tool.label).toBe('Web Search');
    expect(tool.description).toContain('Search the web');
  });

  it('clamps count to [1, 10] and formats results', async () => {
    let capturedCount = 0;
    const provider: WebSearchProvider = {
      name: 'MockProvider',
      async search(query, count) {
        capturedCount = count;
        return { results: [{ title: `Result for ${query}`, url: 'https://example.com', description: 'desc' }] };
      },
    };

    const tool = createSearchTool(provider);
    const result = await tool.execute('tool-1', { query: 'craft', count: 99 });

    expect(capturedCount).toBe(10);
    expect(result.details?.isError).toBeUndefined();
    expect(result.content[0]?.type).toBe('text');
    expect((result.content[0] as any).text).toContain('(via MockProvider)');
  });

  it('automatically falls back when primary provider fails', async () => {
    const provider: WebSearchProvider = {
      name: 'OpenAI',
      async search() {
        throw new Error('401 missing scope');
      },
    };

    const fallbackProvider: WebSearchProvider = {
      name: 'DuckDuckGo',
      async search() {
        return { results: [{ title: 'Fallback hit', url: 'https://fallback.example', description: 'ok' }] };
      },
    };

    const tool = createSearchTool(provider, fallbackProvider);
    const result = await tool.execute('tool-2', { query: 'craft', count: 5 });

    expect(result.details?.isError).toBeUndefined();
    expect((result.content[0] as any).text).toContain('automatically fell back to DuckDuckGo');
    expect((result.content[0] as any).text).toContain('401 missing scope');
    expect((result.content[0] as any).text).toContain('https://fallback.example');
  });

  it('marks failures as errors when primary and fallback both fail', async () => {
    const provider: WebSearchProvider = {
      name: 'OpenAI',
      async search() {
        throw new Error('primary boom');
      },
    };

    const fallbackProvider: WebSearchProvider = {
      name: 'DuckDuckGo',
      async search() {
        throw new Error('fallback boom');
      },
    };

    const tool = createSearchTool(provider, fallbackProvider);
    const result = await tool.execute('tool-3', { query: 'craft', count: -1 });

    expect(result.details?.isError).toBe(true);
    expect((result.content[0] as any).text).toContain('primary (OpenAI) failed');
    expect((result.content[0] as any).text).toContain('fallback (DuckDuckGo) failed');
  });

  it('does not recurse fallback when provider is already fallback provider', async () => {
    const ddgProvider: WebSearchProvider = {
      name: 'DuckDuckGo',
      async search() {
        throw new Error('ddg boom');
      },
    };

    const tool = createSearchTool(ddgProvider, ddgProvider);
    const result = await tool.execute('tool-4', { query: 'craft' });

    expect(result.details?.isError).toBe(true);
    expect((result.content[0] as any).text).toContain('Search failed');
    expect((result.content[0] as any).text).toContain('ddg boom');
  });

  // --- POO-488: recency window, enrichment fields, degradation note ---

  it('accepts recency in the schema and passes it to the provider', async () => {
    let capturedRecency: string | undefined;
    let capturedCount = 0;
    const provider: WebSearchProvider = {
      name: 'Managed Search',
      async search(_query, count, recency) {
        capturedCount = count;
        capturedRecency = recency;
        return { results: [{ title: 'Recent', url: 'https://example.com/recent', description: 'fresh' }] };
      },
    };

    const tool = createSearchTool(provider);
    expect(tool.parameters.properties).toHaveProperty('recency');

    await tool.execute('tool-5', { query: 'latest news', recency: 'oneWeek' });
    expect(capturedRecency).toBe('oneWeek');
    expect(capturedCount).toBe(5);

    await tool.execute('tool-6', { query: 'latest news' });
    expect(capturedRecency).toBeUndefined();
  });

  it('caps each result description at 500 characters', async () => {
    const provider: WebSearchProvider = {
      name: 'Managed Search',
      async search() {
        return {
          results: [
            { title: 'Bloated', url: 'https://example.com/bloat', description: 'x'.repeat(5000) },
            { title: 'Exactly at cap', url: 'https://example.com/cap', description: 'y'.repeat(500) },
          ],
        };
      },
    };

    const tool = createSearchTool(provider);
    const result = await tool.execute('tool-cap', { query: 'craft' });
    const text = (result.content[0] as any).text as string;

    expect(text).toContain(`${'x'.repeat(499)}…`);
    expect(text).not.toContain('x'.repeat(500));
    expect(text).toContain('y'.repeat(500));
  });

  it('says the time window was not applied when the serving provider cannot filter by time', async () => {
    const provider: WebSearchProvider = {
      name: 'OpenAI',
      supportsRecency: false,
      async search() {
        return { results: [{ title: 'Maybe stale', url: 'https://example.com/x', description: 'desc' }] };
      },
    };

    const tool = createSearchTool(provider);
    const withRecency = await tool.execute('tool-recency', { query: 'latest news', recency: 'oneWeek' });
    const text = (withRecency.content[0] as any).text as string;
    expect(text).toContain('The requested time window could not be applied: OpenAI does not support recency filtering.');

    // No recency requested → no honesty note.
    const withoutRecency = await tool.execute('tool-plain', { query: 'latest news' });
    expect(((withoutRecency.content[0] as any).text as string)).not.toContain('time window');

    // Provider that supports recency (managed search) → no note either.
    const capable: WebSearchProvider = {
      name: 'Managed Search',
      supportsRecency: true,
      async search() {
        return { results: [{ title: 'Fresh', url: 'https://example.com/fresh', description: 'desc' }] };
      },
    };
    const capableResult = await createSearchTool(capable).execute('tool-capable', { query: 'latest news', recency: 'oneWeek' });
    expect(((capableResult.content[0] as any).text as string)).not.toContain('time window');
  });

  it('notes the unapplied time window on the fallback provider when the primary fails', async () => {
    const provider: WebSearchProvider = {
      name: 'Managed Search',
      supportsRecency: true,
      async search() {
        throw new Error('channels down');
      },
    };
    const fallbackProvider: WebSearchProvider = {
      name: 'DuckDuckGo',
      supportsRecency: false,
      async search() {
        return { results: [{ title: 'DDG hit', url: 'https://ddg.example/hit', description: 'ok' }] };
      },
    };

    const tool = createSearchTool(provider, fallbackProvider);
    const result = await tool.execute('tool-fallback-recency', { query: 'latest news', recency: 'oneDay' });

    const text = (result.content[0] as any).text as string;
    expect(text).toContain('automatically fell back to DuckDuckGo');
    expect(text).toContain('The requested time window could not be applied: DuckDuckGo does not support recency filtering.');
  });

  it('formats date, site name, and authority only when present', async () => {
    const provider: WebSearchProvider = {
      name: 'Managed Search',
      async search() {
        return { results: [
          {
            title: 'Enriched',
            url: 'https://example.com/enriched',
            description: 'full metadata',
            date: '2026-12-20',
            siteName: 'example.com',
            authority: 3,
          },
          { title: 'Plain', url: 'https://example.com/plain', description: 'bare' },
        ] };
      },
    };

    const tool = createSearchTool(provider);
    const result = await tool.execute('tool-7', { query: 'craft' });
    const text = (result.content[0] as any).text as string;

    expect(text).toContain('date: 2026-12-20');
    expect(text).toContain('site: example.com');
    expect(text).toContain('authority: 3');
    const plainSection = text.split('2. **Plain**')[1] ?? '';
    expect(plainSection).not.toContain('date:');
    expect(plainSection).not.toContain('authority:');
  });

  it('includes the intra-provider degradation note returned with the outcome (no shared slot)', async () => {
    const provider: WebSearchProvider = {
      name: 'Managed Search',
      async search() {
        return {
          results: [{ title: 'Backup hit', url: 'https://example.com/backup', description: 'ok' }],
          note: 'The primary search channel was unavailable, so these results came from the backup channel.',
        };
      },
    };

    const tool = createSearchTool(provider);
    const result = await tool.execute('tool-8', { query: 'craft' });

    expect(result.details?.isError).toBeUndefined();
    expect((result.content[0] as any).text).toContain('backup channel');
    expect((result.content[0] as any).text).toContain('(via Managed Search)');
  });

  it('surfaces the aggregated managed-channel failure through the fallback chain text', async () => {
    const provider: WebSearchProvider = {
      name: 'Managed Search',
      async search() {
        throw new Error('Both managed search channels failed: deepseek-web-search: unavailable; kimi-web-search: unavailable');
      },
    };
    const fallbackProvider: WebSearchProvider = {
      name: 'DuckDuckGo',
      async search() {
        return { results: [{ title: 'DDG hit', url: 'https://ddg.example/hit', description: 'ok' }] };
      },
    };

    const tool = createSearchTool(provider, fallbackProvider);
    const result = await tool.execute('tool-9', { query: 'craft' });

    const text = (result.content[0] as any).text as string;
    expect(result.details?.isError).toBeUndefined();
    expect(text).toContain('Primary search provider (Managed Search) failed');
    expect(text).toContain('automatically fell back to DuckDuckGo');
    expect(text).toContain('Both managed search channels failed');
  });
});
