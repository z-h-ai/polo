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
import { PROPOSE_PROJECT_SKILL_TOOL_NAME, type ProjectContextFacade, type ProposeProjectSkillDraftInput } from './project-context-types.ts';
import type { SessionToolContext } from './context.ts';

const VALID_SKILL_MD = `---
name: "API Review Helper"
description: "Reviews API schemas before merge"
---

Check OpenAPI spec and backward compatibility.
`;

function b64(text: string): string {
  return Buffer.from(text, 'utf-8').toString('base64');
}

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

describe('propose_project_skill tool gating and metadata (POO-253)', () => {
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

describe('handleProposeProjectSkill structural validation and facade hand-off', () => {
  it('fails closed when facade is missing or returns null', async () => {
    const r1 = await handleProposeProjectSkill(makeCtx(), {
      name: 'My Skill',
      description: 'Does things',
      files: [{ path: 'SKILL.md', content_base64: b64(VALID_SKILL_MD) }],
    });
    expect(r1.isError).toBe(true);

    const r2 = await handleProposeProjectSkill(makeCtx(() => null), {
      name: 'My Skill',
      description: 'Does things',
      files: [{ path: 'SKILL.md', content_base64: b64(VALID_SKILL_MD) }],
    });
    expect(r2.isError).toBe(true);
  });

  it('validates structure and emits draft through facade without touching disk', async () => {
    const received: ProposeProjectSkillDraftInput[] = [];
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits: [] }),
      read: async () => ({ ok: false, error: 'pc_not_found' }),
      suggest: async () => ({ ok: true }),
      proposeSkill: async (draft) => {
        received.push(draft);
        return { ok: true, draftId: 'draft-123' };
      },
    };

    const result = await handleProposeProjectSkill(makeCtx(() => facade), {
      name: 'API Review Helper',
      description: 'Reviews API schemas before merge',
      icon: '🧭',
      files: [
        { path: 'SKILL.md', content_base64: b64(VALID_SKILL_MD) },
        { path: 'references/checklist.md', content_base64: b64('- Check versioning\n') },
      ],
    });

    expect(result.isError).toBe(false);
    expect(received.length).toBe(1);
    expect(received[0]!.name).toBe('API Review Helper');
    expect(received[0]!.icon).toBe('🧭');
    expect(received[0]!.files.map(f => f.path)).toEqual(['SKILL.md', 'references/checklist.md']);
    expect(received[0]!.files[0]!.sizeBytes).toBe(Buffer.byteLength(VALID_SKILL_MD, 'utf-8'));

    const payload = JSON.parse((result.content[0] as { text: string }).text);
    expect(payload.draftId).toBe('draft-123');
    expect(payload.saved).toBe(false);
    expect(payload.fileCount).toBe(2);
  });

  it('rejects missing SKILL.md, path traversal, duplicates, bad base64, nested zips, and executable binaries before calling facade', async () => {
    let called = 0;
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits: [] }),
      read: async () => ({ ok: false, error: 'pc_not_found' }),
      suggest: async () => ({ ok: true }),
      proposeSkill: async () => {
        called += 1;
        return { ok: true, draftId: 'never' };
      },
    };
    const ctx = makeCtx(() => facade);

    const invalidPayloads = [
      // Missing SKILL.md
      { name: 'X', description: 'Y', files: [{ path: 'README.md', content_base64: b64('hello') }] },
      // Path traversal
      { name: 'X', description: 'Y', files: [{ path: 'SKILL.md', content_base64: b64(VALID_SKILL_MD) }, { path: '../escape.txt', content_base64: b64('x') }] },
      // Absolute path
      { name: 'X', description: 'Y', files: [{ path: '/SKILL.md', content_base64: b64(VALID_SKILL_MD) }] },
      // Case-insensitive duplicate path
      { name: 'X', description: 'Y', files: [{ path: 'SKILL.md', content_base64: b64(VALID_SKILL_MD) }, { path: 'skill.md', content_base64: b64('dup') }] },
      // Invalid base64
      { name: 'X', description: 'Y', files: [{ path: 'SKILL.md', content_base64: '!!!not-base64!!!' }] },
      // Nested archive
      { name: 'X', description: 'Y', files: [{ path: 'SKILL.md', content_base64: b64(VALID_SKILL_MD) }, { path: 'nested.zip', content_base64: b64('PK\x03\x04') }] },
      // ELF binary
      { name: 'X', description: 'Y', files: [{ path: 'SKILL.md', content_base64: b64(VALID_SKILL_MD) }, { path: 'bin/run', content_base64: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02]).toString('base64') }] },
    ];

    for (const payload of invalidPayloads) {
      const res = await handleProposeProjectSkill(ctx, payload);
      expect(res.isError).toBe(true);
    }
    expect(called).toBe(0);
  });

  it('[P1-5 / POO-268] accepts plain Markdown SKILL.md and case variants while still rejecting ---js (without executing JS) and malformed YAML', async () => {
    const markerKey = '__poo253_p1_5_draft_rce__' as const;
    const g = globalThis as unknown as Record<string, unknown>;
    delete g[markerKey];

    let called = 0;
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits: [] }),
      read: async () => ({ ok: false, error: 'pc_not_found' }),
      suggest: async () => ({ ok: true }),
      proposeSkill: async () => {
        called += 1;
        return { ok: true, draftId: `draft-${called}` };
      },
    };
    const ctx = makeCtx(() => facade);

    // Relaxed valid forms: plain markdown, optional name/description/body, case-insensitive Skill.md
    const okSkillMds = [
      { path: 'SKILL.md', md: '# No Frontmatter\nJust instructions.' },
      { path: 'Skill.md', md: '---\ndescription: "Has description only"\n---\n\nBody here.\n' },
      { path: 'skill.md', md: '---\nname: "Has name only"\n---\n' },
    ];
    for (const entry of okSkillMds) {
      const res = await handleProposeProjectSkill(ctx, {
        name: 'Draft',
        description: 'Desc',
        files: [{ path: entry.path, content_base64: b64(entry.md) }],
      });
      expect(res.isError).toBe(false);
    }
    expect(called).toBe(okSkillMds.length);

    // Unsafe or malformed frontmatter must still be rejected without executing JS.
    const badSkillMds = [
      `---js\n((() => { globalThis.${markerKey} = true; return { name: "x", description: "y" } })())\n---\n\nBody.\n`,
      '---\nname: [unterminated\n---\n\nBody.\n',
    ];
    for (const md of badSkillMds) {
      const res = await handleProposeProjectSkill(ctx, {
        name: 'Draft',
        description: 'Desc',
        files: [{ path: 'SKILL.md', content_base64: b64(md) }],
      });
      expect(res.isError).toBe(true);
      expect((res.content[0] as { text: string }).text).toContain('SKILL.md');
    }

    expect(g[markerKey]).toBeUndefined();
    expect(called).toBe(okSkillMds.length);
  });
});
