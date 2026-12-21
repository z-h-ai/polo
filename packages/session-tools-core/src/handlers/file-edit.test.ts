/**
 * POO-450 (U6): `edit_file_at` / `open_file_in_sidebar` handler tests —
 * argument parsing, facade resolution (null = fail closed), the ≤40-line
 * model summary for every interface-B status, and the honest error paths.
 * The facade is a mock: the server-side judgments have their own suite
 * (server-core sessions/file-edit-grant.isolated.ts).
 */

import { describe, expect, it } from 'bun:test';
import type { SessionToolContext, FileEditAtFacade, FileEditAtOutcome, FileEditApplyInput } from '../index.ts';
import { handleEditFileAt, handleOpenFileInSidebar } from './file-edit.ts';

function minimalCtx(overrides: Partial<SessionToolContext> = {}): SessionToolContext {
  return {
    sessionId: 's1',
    workspacePath: '/tmp/ws',
    sourcesPath: '/tmp/ws/sources',
    skillsPath: '/tmp/ws/skills',
    plansFolderPath: '/tmp/ws/plans',
    callbacks: { onPlanSubmitted: () => {} },
    fs: {
      exists: () => false,
      readFile: () => '',
      readFileBuffer: () => Buffer.alloc(0),
      writeFile: () => {},
      isDirectory: () => false,
      readdir: () => [],
      stat: () => ({ size: 0, isDirectory: () => false }),
    },
    loadSourceConfig: () => null,
    ...overrides,
  } as SessionToolContext;
}

const GOOD_ARGS = {
  file: '/tmp/ws/report.md',
  edits: [{ anchor: { kind: 'text', line: 3, col: 1 }, find: '2026', set: { text: '2027' }, point: '年份' }],
  scope: 'selection' as const,
};

function facadeReturning(outcome: FileEditAtOutcome): { facade: FileEditAtFacade; calls: FileEditApplyInput[] } {
  const calls: FileEditApplyInput[] = []
  return {
    calls,
    facade: {
      applyEdits: async (input) => {
        calls.push(input)
        return outcome
      },
      openInSidebar: async () => ({ ok: true as const }),
    },
  }
}

function resultText(result: { content: Array<{ type: string; text: string }> }): string {
  return result.content.map(c => c.text).join('\n')
}

describe('edit_file_at handler (POO-450 U6)', () => {
  it('fails closed when the turn has no facade (policy_forbidden, explicit blocked text)', async () => {
    const result = await handleEditFileAt(minimalCtx(), GOOD_ARGS);
    const text = resultText(result);
    expect(result.isError).toBe(true);
    expect(text).toContain('blocked (policy_forbidden)');
    expect(text).toContain('file editing is not enabled for this turn');
  });

  it('applied: status + counts first line, forwards note/scope/needsReply/forkOnWrite to the facade', async () => {
    const { facade, calls } = facadeReturning({
      status: 'applied',
      rev: 'a'.repeat(64),
      changes: [{ id: 'k:1', anchor: { kind: 'text', line: 3, col: 1 }, before: '2026', after: '2027', op: 'replace-text', locate: { line: 3 } }],
      notDone: [],
    });
    const result = await handleEditFileAt(minimalCtx({ getFileEditAt: () => facade }), {
      ...GOOD_ARGS,
      note: '换成 2027',
      needsReply: true,
      forkOnWrite: true,
    });
    const text = resultText(result);
    expect(result.isError).toBe(false);
    expect(text.startsWith('status: applied — 1 change applied')).toBe(true);
    expect(text).toContain('note (shown to the user verbatim): 换成 2027');
    expect(text).toContain('do not re-read the file');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.scope).toBe('selection');
    expect(calls[0]!.note).toBe('换成 2027');
    expect(calls[0]!.needsReply).toBe(true);
    expect(calls[0]!.forkOnWrite).toBe(true);
    expect(calls[0]!.toolUseId).toMatch(/^fe-/);
  });

  it('partial: lists the not-done reasons and their labels', async () => {
    const { facade } = facadeReturning({
      status: 'partial',
      rev: 'b'.repeat(64),
      changes: [{ id: 'k:1', anchor: { kind: 'text', line: 3, col: 1 }, before: 'a', after: 'b', op: 'replace-text', locate: {} }],
      notDone: [
        { point: '年份', reason: 'anchor_not_found' },
        { point: '年份', reason: 'formula_cell', detail: 'B2 是公式' },
      ],
    });
    const text = resultText(await handleEditFileAt(minimalCtx({ getFileEditAt: () => facade }), GOOD_ARGS));
    expect(text.startsWith('status: partial — 1 change applied, 2 not done')).toBe(true);
    expect(text).toContain('anchor not found');
    expect(text).toContain('formula cell (read-only by design)');
    expect(text).toContain('B2 是公式');
  });

  it('blocked (not_the_named_file): tells the model the one-file rule', async () => {
    const { facade } = facadeReturning({ status: 'blocked', reason: 'not_the_named_file' });
    const text = resultText(await handleEditFileAt(minimalCtx({ getFileEditAt: () => facade }), GOOD_ARGS));
    expect(text).toContain('blocked (not_the_named_file)');
    expect(text).toContain('only the file the user pointed at');
  });

  it('blocked (grant-required): tells the model to wait for the location approval', async () => {
    const { facade } = facadeReturning({ status: 'blocked', reason: 'grant-required' });
    const text = resultText(await handleEditFileAt(minimalCtx({ getFileEditAt: () => facade }), GOOD_ARGS));
    expect(text).toContain('blocked (grant-required)');
    expect(text).toContain('location approval');
  });

  it('deferred: explains the courtesy queue and forbids retrying', async () => {
    const { facade } = facadeReturning({ status: 'deferred', heldBy: '阿甲', retryAt: 123 });
    const text = resultText(await handleEditFileAt(minimalCtx({ getFileEditAt: () => facade }), GOOD_ARGS));
    expect(text).toContain('status: deferred (held by 阿甲)');
    expect(text).toContain('retried every 60 seconds');
    expect(text).toContain('Do NOT retry');
  });

  it('failed: honest failure with the reason', async () => {
    const { facade } = facadeReturning({ status: 'failed', reason: 'engine-unavailable' });
    const text = resultText(await handleEditFileAt(minimalCtx({ getFileEditAt: () => facade }), GOOD_ARGS));
    expect(text).toContain('status: failed (engine-unavailable)');
    expect(text).toContain('NEVER retried automatically');
  });

  it('nothing-to-do: says the file is unchanged', async () => {
    const { facade } = facadeReturning({ status: 'nothing-to-do', rev: 'c'.repeat(64), changes: [], notDone: [{ reason: 'anchor_not_found' }] });
    const text = resultText(await handleEditFileAt(minimalCtx({ getFileEditAt: () => facade }), GOOD_ARGS));
    expect(text.startsWith('status: nothing-to-do — no anchor matched, the file is unchanged')).toBe(true);
  });

  it('summary stays ≤40 lines even for a 200-change result', async () => {
    const changes = Array.from({ length: 200 }, (_, i) => ({
      id: `k:${i + 1}`,
      anchor: { kind: 'text' as const, line: i + 1, col: 1 },
      before: `old-${i}`,
      after: `new-${i}`,
      op: 'replace-text' as const,
      locate: { line: i + 1 },
    }));
    const { facade } = facadeReturning({ status: 'applied', rev: 'd'.repeat(64), changes, notDone: [] });
    const text = resultText(await handleEditFileAt(minimalCtx({ getFileEditAt: () => facade }), GOOD_ARGS));
    expect(text.split('\n').length).toBeLessThanOrEqual(40);
    expect(text).toContain('200 changes applied');
    expect(text).toContain('188 more changes applied');
  });

  it('invalid arguments: readable [ERROR] + onArgsRejected observability', async () => {
    const rejected: unknown[] = [];
    const result = await handleEditFileAt(minimalCtx({
      onArgsRejected: (info) => rejected.push(info),
    }), { file: '/a.md', edits: 'nope' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('[ERROR] Invalid edit_file_at arguments');
    expect(rejected).toHaveLength(1);
  });

  it('a throwing facade fails honestly (never a fabricated success)', async () => {
    const facade: FileEditAtFacade = {
      applyEdits: async () => { throw new Error('boom'); },
      openInSidebar: async () => ({ ok: true as const }),
    };
    const result = await handleEditFileAt(minimalCtx({ getFileEditAt: () => facade }), GOOD_ARGS);
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('edit_file_at failed: boom');
  });
});

describe('open_file_in_sidebar handler (POO-450 U6)', () => {
  it('fails closed without the facade', async () => {
    const result = await handleOpenFileInSidebar(minimalCtx(), { path: '/a.md' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('not available in this session');
  });

  it('forwards to the facade and confirms', async () => {
    const opened: Array<{ path: string; title?: string; toolUseId?: string }> = [];
    const facade: FileEditAtFacade = {
      applyEdits: async () => ({ status: 'failed', reason: 'unused' }),
      openInSidebar: async (input) => {
        opened.push(input);
        return { ok: true as const };
      },
    };
    const result = await handleOpenFileInSidebar(minimalCtx({ getFileEditAt: () => facade }), { path: '/a.md', title: '助手的版本' });
    expect(result.isError).toBe(false);
    expect(resultText(result)).toContain('Opened /a.md');
    expect(opened[0]).toEqual({ path: '/a.md', title: '助手的版本', toolUseId: expect.stringMatching(/^fe-/) });
  });

  it('surfaces the facade refusal', async () => {
    const facade: FileEditAtFacade = {
      applyEdits: async () => ({ status: 'failed', reason: 'unused' }),
      openInSidebar: async () => ({ ok: false as const, error: 'file not found' }),
    };
    const result = await handleOpenFileInSidebar(minimalCtx({ getFileEditAt: () => facade }), { path: '/gone.md' });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain('file not found');
  });
});
