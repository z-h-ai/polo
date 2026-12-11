import { describe, expect, it } from 'bun:test';
import {
  SESSION_TOOL_DEFS,
  getSessionToolDefs,
  getSessionToolNames,
  getToolDefsAsJsonSchema,
  getSessionSafeAllowedToolNames,
  getSessionSafeBlockedToolNames,
} from './tool-defs.ts';
import { handleProposeProjectPrompt } from './handlers/project-context.ts';
import { PROPOSE_PROJECT_PROMPT_TOOL_NAME, type ProjectContextFacade, type ProposeProjectPromptDraftInput } from './project-context-types.ts';
import type { SessionToolContext } from './context.ts';

function makeCtx(getProjectContext?: () => ProjectContextFacade | null): SessionToolContext {
  return {
    sessionId: 'sess-prompt-draft-1',
    workspacePath: '/tmp/ws',
    sourcesPath: '/tmp/ws/sources',
    skillsPath: '/tmp/ws/skills',
    plansFolderPath: '/tmp/ws/plans',
    callbacks: {
      onPlanSubmitted: () => {},
      onAuthRequest: () => {},
    },
    fs: {
      exists: () => false,
      readFile: () => '',
      readFileBuffer: () => Buffer.alloc(0),
      writeFile: () => {},
      readdir: () => [],
      stat: () => ({ size: 0, isDirectory: () => false }),
      isDirectory: () => false,
    },
    loadSourceConfig: () => null,
    ...(getProjectContext ? { getProjectContext } : {}),
  } as SessionToolContext;
}

describe('propose_project_prompt tool gating and metadata (POO-305)', () => {
  it('fails closed when allowProjectContext is omitted or false', () => {
    expect(getSessionToolNames().has(PROPOSE_PROJECT_PROMPT_TOOL_NAME)).toBe(false);
    expect(getSessionToolDefs({ allowProjectContext: false }).some(d => d.name === PROPOSE_PROJECT_PROMPT_TOOL_NAME)).toBe(false);
    expect(getToolDefsAsJsonSchema({ prefix: 'mcp__session__', allowProjectContext: false }).some(d => d.name === 'mcp__session__propose_project_prompt')).toBe(false);
  });

  it('registers under allowProjectContext: true as a safe-mode-blocked, non-readOnly registry tool', () => {
    const def = getSessionToolDefs({ allowProjectContext: true }).find(d => d.name === PROPOSE_PROJECT_PROMPT_TOOL_NAME);
    expect(def).toBeDefined();
    expect(def?.executionMode).toBe('registry');
    expect(def?.safeMode).toBe('block');
    expect(def?.readOnly).toBe(false);
    expect(SESSION_TOOL_DEFS.some(d => d.name === PROPOSE_PROJECT_PROMPT_TOOL_NAME)).toBe(true);
    expect(getToolDefsAsJsonSchema({ prefix: 'mcp__session__', allowProjectContext: true }).some(d => d.name === 'mcp__session__propose_project_prompt')).toBe(true);
    expect(getSessionSafeAllowedToolNames({ allowProjectContext: true }).has(PROPOSE_PROJECT_PROMPT_TOOL_NAME)).toBe(false);
    expect(getSessionSafeBlockedToolNames({ allowProjectContext: true }).has(PROPOSE_PROJECT_PROMPT_TOOL_NAME)).toBe(true);
  });
});

describe('handleProposeProjectPrompt structural validation and facade hand-off', () => {
  it('fails closed when facade is missing or returns null', async () => {
    const r1 = await handleProposeProjectPrompt(makeCtx(), {
      name: '整理本周周报',
      description: '把本周会话整理成周报',
      body: '整理 $ARGUMENTS',
    });
    expect(r1.isError).toBe(true);

    const r2 = await handleProposeProjectPrompt(makeCtx(() => null), {
      name: '整理本周周报',
      description: '把本周会话整理成周报',
      body: '整理 $ARGUMENTS',
    });
    expect(r2.isError).toBe(true);
  });

  it('rejects structurally invalid args without reaching the facade', async () => {
    let facadeCalls = 0;
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits: [] }),
      read: async () => ({ ok: false, error: 'pc_not_found' }),
      suggest: async () => ({ ok: true }),
      proposePrompt: async () => { facadeCalls += 1; return { ok: true, draftId: 'x' } },
    };

    // Blank name (after trim) — the schema's min(1) runs post-trim.
    const r1 = await handleProposeProjectPrompt(makeCtx(() => facade), { name: '   ', description: 'd', body: 'b' });
    expect(r1.isError).toBe(true);
    // Name over the contract's 64-char limit.
    const r2 = await handleProposeProjectPrompt(makeCtx(() => facade), { name: '好'.repeat(65), description: 'd', body: 'b' });
    expect(r2.isError).toBe(true);
    // Missing body entirely.
    const r3 = await handleProposeProjectPrompt(makeCtx(() => facade), { name: 'ok', description: 'd' });
    expect(r3.isError).toBe(true);
    // Strict schema: unknown keys rejected.
    const r4 = await handleProposeProjectPrompt(makeCtx(() => facade), { name: 'ok', description: 'd', body: 'b', files: [] });
    expect(r4.isError).toBe(true);
    expect(facadeCalls).toBe(0);
  });

  // POO-324: the description is optional — an omitted one reaches the facade
  // as undefined (the server-core facade then derives it from the body).
  it('hands the draft to the facade with description undefined when omitted', async () => {
    const received: ProposeProjectPromptDraftInput[] = [];
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits: [] }),
      read: async () => ({ ok: false, error: 'pc_not_found' }),
      suggest: async () => ({ ok: true }),
      proposePrompt: async (draft) => {
        received.push(draft);
        return { ok: true, draftId: 'draft-pp-2' };
      },
    };

    const result = await handleProposeProjectPrompt(makeCtx(() => facade), {
      name: '整理本周周报',
      body: '整理 $ARGUMENTS',
    });
    expect(result.isError).toBe(false);
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({ name: '整理本周周报', description: undefined, body: '整理 $ARGUMENTS' });
  });

  // POO-324: the schema has no `.min(1)` after trim — a whitespace-only
  // description rides to the facade as '' (the server-core facade then falls
  // back to the body-derived description instead of failing the nonBlank
  // check).
  it('hands the draft to the facade with description "" when it is whitespace-only', async () => {
    const received: ProposeProjectPromptDraftInput[] = [];
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits: [] }),
      read: async () => ({ ok: false, error: 'pc_not_found' }),
      suggest: async () => ({ ok: true }),
      proposePrompt: async (draft) => {
        received.push(draft);
        return { ok: true, draftId: 'draft-pp-3' };
      },
    };

    const result = await handleProposeProjectPrompt(makeCtx(() => facade), {
      name: '整理本周周报',
      description: '   ',
      body: '整理 $ARGUMENTS',
    });
    expect(result.isError).toBe(false);
    expect(received).toHaveLength(1);
    expect(received[0]!.description).toBe('');
  });

  // POO-324: models told not to fill a description often send `null` — it is
  // equivalent to omission, folded to undefined before the facade sees it.
  it('hands the draft to the facade with description undefined when the model sends null', async () => {
    const received: ProposeProjectPromptDraftInput[] = [];
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits: [] }),
      read: async () => ({ ok: false, error: 'pc_not_found' }),
      suggest: async () => ({ ok: true }),
      proposePrompt: async (draft) => {
        received.push(draft);
        return { ok: true, draftId: 'draft-pp-4' };
      },
    };

    const result = await handleProposeProjectPrompt(makeCtx(() => facade), {
      name: '整理本周周报',
      description: null,
      body: '整理 $ARGUMENTS',
    });
    expect(result.isError).toBe(false);
    expect(received).toHaveLength(1);
    expect(received[0]!.description).toBeUndefined();
  });

  it('trims name/description and hands the draft to the facade without touching anything', async () => {
    const received: ProposeProjectPromptDraftInput[] = [];
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits: [] }),
      read: async () => ({ ok: false, error: 'pc_not_found' }),
      suggest: async () => ({ ok: true }),
      proposePrompt: async (draft) => {
        received.push(draft);
        return { ok: true, draftId: 'draft-pp-1' };
      },
    };

    const result = await handleProposeProjectPrompt(makeCtx(() => facade), {
      name: '  整理本周周报  ',
      description: '  把本周会话整理成周报  ',
      body: '整理 $ARGUMENTS',
    });
    expect(result.isError).toBe(false);
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({ name: '整理本周周报', description: '把本周会话整理成周报', body: '整理 $ARGUMENTS' });
    const payload = JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
    expect(payload.draftId).toBe('draft-pp-1');
    expect(payload.saved).toBe(false);
  });

  it('surfaces a facade rejection as a tool error', async () => {
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits: [] }),
      read: async () => ({ ok: false, error: 'pc_not_found' }),
      suggest: async () => ({ ok: true }),
      proposePrompt: async () => ({ ok: false, error: 'pprompt_validation_error: name is reserved' }),
    };
    const result = await handleProposeProjectPrompt(makeCtx(() => facade), {
      name: 'compact',
      description: 'd',
      body: 'b',
    });
    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0]!.text).toContain('pprompt_validation_error');
  });
});
