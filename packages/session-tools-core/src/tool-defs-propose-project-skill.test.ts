import { describe, expect, it } from 'bun:test';
import {
  SESSION_TOOL_DEFS,
  getSessionToolDefs,
  getSessionToolNames,
  getToolDefsAsJsonSchema,
  getSessionSafeAllowedToolNames,
  getSessionSafeBlockedToolNames,
} from './tool-defs.ts';
import { handleProposeProjectSkill } from './handlers/project-context.ts';
import { PROPOSE_PROJECT_SKILL_TOOL_NAME, ProposeProjectSkillArgsSchema, type ProjectContextFacade, type ProposeProjectSkillDraftInput } from './project-context-types.ts';
import type { SessionToolContext } from './context.ts';

function makeCtx(getProjectContext?: () => ProjectContextFacade | null): SessionToolContext {
  return {
    sessionId: 'sess-draft-1',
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

describe('propose_project_skill tool gating and metadata (POO-253 / POO-331 S6)', () => {
  it('fails closed when allowProjectContext is omitted or false', () => {
    expect(getSessionToolNames().has(PROPOSE_PROJECT_SKILL_TOOL_NAME)).toBe(false);
    expect(getSessionToolDefs({ allowProjectContext: false }).some(d => d.name === PROPOSE_PROJECT_SKILL_TOOL_NAME)).toBe(false);
    expect(getToolDefsAsJsonSchema({ prefix: 'mcp__session__', allowProjectContext: false }).some(d => d.name === 'mcp__session__propose_project_skill')).toBe(false);
  });

  it('registers under allowProjectContext: true as a safe-mode-blocked, non-readOnly registry tool', () => {
    const def = getSessionToolDefs({ allowProjectContext: true }).find(d => d.name === PROPOSE_PROJECT_SKILL_TOOL_NAME);
    expect(def).toBeDefined();
    expect(def?.executionMode).toBe('registry');
    expect(def?.safeMode).toBe('block');
    expect(def?.readOnly).toBe(false);
    expect(SESSION_TOOL_DEFS.some(d => d.name === PROPOSE_PROJECT_SKILL_TOOL_NAME)).toBe(true);
    expect(getToolDefsAsJsonSchema({ prefix: 'mcp__session__', allowProjectContext: true }).some(d => d.name === 'mcp__session__propose_project_skill')).toBe(true);
    expect(getSessionSafeAllowedToolNames({ allowProjectContext: true }).has(PROPOSE_PROJECT_SKILL_TOOL_NAME)).toBe(false);
    expect(getSessionSafeBlockedToolNames({ allowProjectContext: true }).has(PROPOSE_PROJECT_SKILL_TOOL_NAME)).toBe(true);
  });
});

describe('propose_project_skill S6 schema: location only, no bytes ever', () => {
  it('parses the new { name, description, icon?, sourcePath } shape and trims the strings', () => {
    const parsed = ProposeProjectSkillArgsSchema.safeParse({
      name: '  API Review Helper  ',
      description: 'Reviews API schemas before merge',
      icon: '🧭',
      sourcePath: '  /Users/u/Downloads/api-review.zip  ',
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.name).toBe('API Review Helper');
      expect(parsed.data.sourcePath).toBe('/Users/u/Downloads/api-review.zip');
      expect(parsed.data.icon).toBe('🧭');
    }
  });

  it('REJECTS the removed files/content_base64 fields (strict schema — file content can no longer ride the tool)', () => {
    // The old shape: an inline files array — rejected outright.
    expect(ProposeProjectSkillArgsSchema.safeParse({
      name: 'X',
      description: 'Y',
      files: [{ path: 'SKILL.md', content_base64: Buffer.from('hello').toString('base64') }],
    }).success).toBe(false);
    // A stray content_base64 key alongside sourcePath — rejected.
    expect(ProposeProjectSkillArgsSchema.safeParse({
      name: 'X',
      description: 'Y',
      sourcePath: '/tmp/a.zip',
      content_base64: Buffer.from('hello').toString('base64'),
    }).success).toBe(false);
    // Extra unknown key — rejected.
    expect(ProposeProjectSkillArgsSchema.safeParse({
      name: 'X',
      description: 'Y',
      sourcePath: '/tmp/a.zip',
      confirm: true,
    }).success).toBe(false);
    // Missing sourcePath — rejected.
    expect(ProposeProjectSkillArgsSchema.safeParse({ name: 'X', description: 'Y' }).success).toBe(false);
  });
});

describe('handleProposeProjectSkill: location hand-off to stageSkillDraft', () => {
  it('fails closed when facade is missing or returns null', async () => {
    const r1 = await handleProposeProjectSkill(makeCtx(), {
      name: 'My Skill',
      description: 'Does things',
      sourcePath: '/Users/u/Downloads/my-skill.zip',
    });
    expect(r1.isError).toBe(true);

    const r2 = await handleProposeProjectSkill(makeCtx(() => null), {
      name: 'My Skill',
      description: 'Does things',
      sourcePath: '/Users/u/Downloads/my-skill.zip',
    });
    expect(r2.isError).toBe(true);
  });

  it('forwards the location + display fields to stageSkillDraft verbatim and reports the draft id', async () => {
    const received: ProposeProjectSkillDraftInput[] = [];
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits: [] }),
      read: async () => ({ ok: false, error: 'pc_not_found' }),
      suggest: async () => ({ ok: true }),
      stageSkillDraft: async (draft) => {
        received.push(draft);
        return { ok: true, draftId: 'draft-123' };
      },
    };

    const result = await handleProposeProjectSkill(makeCtx(() => facade), {
      name: 'API Review Helper',
      description: 'Reviews API schemas before merge',
      icon: '🧭',
      sourcePath: '/Users/u/Downloads/api-review.zip',
    });

    expect(result.isError).toBe(false);
    expect(received.length).toBe(1);
    expect(received[0]!.name).toBe('API Review Helper');
    expect(received[0]!.description).toBe('Reviews API schemas before merge');
    expect(received[0]!.icon).toBe('🧭');
    expect(received[0]!.sourcePath).toBe('/Users/u/Downloads/api-review.zip');

    const text = (result.content[0] as { text: string }).text;
    const payload = JSON.parse(text);
    expect(payload.draftId).toBe('draft-123');
    expect(payload.saved).toBe(false);
    // D8 probes: the tool result carries NO file content and no base64.
    expect(text).not.toMatch(/base64/i);
    expect(text).not.toMatch(/content_base64/);
    expect(text).not.toContain('/Users/u');
  });

  it('carries a staging failure as an invalid-arguments-style error without retry advice', async () => {
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits: [] }),
      read: async () => ({ ok: false, error: 'pc_not_found' }),
      suggest: async () => ({ ok: true }),
      stageSkillDraft: async () => ({ ok: false, error: 'pskill_invalid_package' }),
    };
    const result = await handleProposeProjectSkill(makeCtx(() => facade), {
      name: 'Broken',
      description: 'Fails validation',
      sourcePath: '/Users/u/Downloads/broken.zip',
    });
    expect(result.isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain('pskill_invalid_package');
    // No fabricated success anywhere.
    expect(text).not.toContain('draft-');
  });
});
