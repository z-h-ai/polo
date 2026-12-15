import { describe, expect, it } from 'bun:test';
import {
  getSessionToolDefs,
  getSessionToolNames,
  getToolDefsAsJsonSchema,
  getSessionSafeAllowedToolNames,
  getSessionSafeBlockedToolNames,
} from './tool-defs.ts';
import { handleInspectProjectSkill, handleInstallProjectSkill } from './handlers/project-context.ts';
import {
  INSPECT_PROJECT_SKILL_TOOL_NAME,
  INSTALL_PROJECT_SKILL_TOOL_NAME,
  PROJECT_CONTEXT_TOOL_NAMES,
  PROJECT_CONTEXT_TOOL_NAME_SET,
  InspectProjectSkillArgsSchema,
  InstallProjectSkillArgsSchema,
  type ProjectContextFacade,
  type ProjectSkillInspectResult,
  type ProjectSkillInstallResult,
} from './project-context-types.ts';
import type { SessionToolContext } from './context.ts';

function makeCtx(getProjectContext?: () => ProjectContextFacade | null): SessionToolContext {
  return {
    sessionId: 'sess-skill-install-1',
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
  } as unknown as SessionToolContext;
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map(c => c.text ?? '').join('\n');
}

/** D8 probe: no file content may appear in any tool result. */
function assertNoContentPayload(text: string): void {
  expect(text).not.toMatch(/content_base64/);
  expect(text).not.toMatch(/base64/i);
  // No long base64-shaped runs anywhere in the result.
  expect(text).not.toMatch(/[A-Za-z0-9+/]{80,}={0,2}/);
}

describe('inspect_project_skill / install_project_skill registration and gating (POO-331 S2)', () => {
  it('registers both tools under allowProjectContext and hides them otherwise', () => {
    expect(getSessionToolNames().has(INSPECT_PROJECT_SKILL_TOOL_NAME)).toBe(false);
    expect(getSessionToolNames().has(INSTALL_PROJECT_SKILL_TOOL_NAME)).toBe(false);
    expect(getSessionToolDefs({ allowProjectContext: false }).some(d => d.name === INSPECT_PROJECT_SKILL_TOOL_NAME)).toBe(false);
    expect(getSessionToolDefs({ allowProjectContext: false }).some(d => d.name === INSTALL_PROJECT_SKILL_TOOL_NAME)).toBe(false);

    const inspect = getSessionToolDefs({ allowProjectContext: true }).find(d => d.name === INSPECT_PROJECT_SKILL_TOOL_NAME);
    const install = getSessionToolDefs({ allowProjectContext: true }).find(d => d.name === INSTALL_PROJECT_SKILL_TOOL_NAME);
    expect(inspect?.executionMode).toBe('registry');
    expect(inspect?.safeMode).toBe('allow');
    expect(inspect?.readOnly).toBe(true);
    // The write tool is safe-mode BLOCKED and not read-only, exactly like the
    // other user-disposition tools.
    expect(install?.executionMode).toBe('registry');
    expect(install?.safeMode).toBe('block');
    expect(install?.readOnly).toBe(false);

    const names = getToolDefsAsJsonSchema({ prefix: 'mcp__session__', allowProjectContext: true }).map(d => d.name);
    expect(names).toContain('mcp__session__inspect_project_skill');
    expect(names).toContain('mcp__session__install_project_skill');
  });

  it('safe mode: inspect stays AVAILABLE, install is BLOCKED', () => {
    const allowed = getSessionSafeAllowedToolNames({ allowProjectContext: true });
    const blocked = getSessionSafeBlockedToolNames({ allowProjectContext: true });
    expect(allowed.has(INSPECT_PROJECT_SKILL_TOOL_NAME)).toBe(true);
    expect(blocked.has(INSPECT_PROJECT_SKILL_TOOL_NAME)).toBe(false);
    expect(blocked.has(INSTALL_PROJECT_SKILL_TOOL_NAME)).toBe(true);
    expect(allowed.has(INSTALL_PROJECT_SKILL_TOOL_NAME)).toBe(false);
  });

  it('the ONE project tool name constant carries all eight gated names and drives the filter', () => {
    // POO-332 T3: upload_project_files joins as the third chat-side write tool
    // (Plan D11-T3 名单常量加第三项) — POO-376 adds the two READ-ONLY
    // line-level tools (project_context_grep / project_context_read_lines),
    // so the tuple is intentionally ten now.
    expect(PROJECT_CONTEXT_TOOL_NAMES).toEqual([
      'project_context_search',
      'project_context_read',
      'project_context_suggest',
      'propose_project_skill',
      'propose_project_prompt',
      'inspect_project_skill',
      'install_project_skill',
      'upload_project_files',
      'project_context_grep',
      'project_context_read_lines',
    ]);
    for (const name of PROJECT_CONTEXT_TOOL_NAMES) {
      expect(PROJECT_CONTEXT_TOOL_NAME_SET.has(name)).toBe(true);
      // Every constant member must really be gated: with the flag off none of
      // them survives the filter.
      expect(getSessionToolDefs({ allowProjectContext: false }).some(d => d.name === name)).toBe(false);
    }
  });

  it('both schemas are strict and take only the location', () => {
    expect(InspectProjectSkillArgsSchema.safeParse({ sourcePath: '/tmp/a.zip', extra: 1 }).success).toBe(false);
    expect(InstallProjectSkillArgsSchema.safeParse({ sourcePath: '/tmp/a.zip', confirm: true }).success).toBe(false);
    expect(InspectProjectSkillArgsSchema.safeParse({}).success).toBe(false);
    const parsed = InstallProjectSkillArgsSchema.safeParse({ sourcePath: '  /tmp/a.zip  ' });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.sourcePath).toBe('/tmp/a.zip');
  });
});

describe('handleInspectProjectSkill (POO-331 S2)', () => {
  it('fails closed when the facade is missing or lacks the method', async () => {
    expect((await handleInspectProjectSkill(makeCtx(), { sourcePath: '/x' })).isError).toBe(true);
    expect((await handleInspectProjectSkill(makeCtx(() => null), { sourcePath: '/x' })).isError).toBe(true);
  });

  it('reports name/description/file list/total bytes with ZERO writes and no file contents', async () => {
    const calls: Array<{ sourcePath: string }> = [];
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits: [] }),
      read: async () => ({ ok: false, error: 'pc_not_found' }),
      suggest: async () => ({ ok: true }),
      inspectProjectSkillPackage: async (input) => {
        calls.push(input);
        const result: ProjectSkillInspectResult = {
          ok: true,
          name: 'Release Notes',
          description: 'Drafts release notes',
          files: [
            { path: 'SKILL.md', sizeBytes: 120 },
            { path: 'references/tone.md', sizeBytes: 64 },
          ],
          totalBytes: 184,
        };
        return result;
      },
    };

    const result = await handleInspectProjectSkill(makeCtx(() => facade), { sourcePath: '/Users/u/Downloads/notes.zip' });
    expect(result.isError).toBe(false);
    expect(calls).toEqual([{ sourcePath: '/Users/u/Downloads/notes.zip' }]);

    const text = textOf(result);
    const firstLine = text.split('\n')[0]!;
    expect(firstLine.startsWith('Error:')).toBe(false);
    expect(firstLine.startsWith('error:')).toBe(false);
    expect(firstLine.startsWith('[ERROR]')).toBe(false);
    expect(firstLine).toContain('Release Notes');
    expect(firstLine).toContain('2');
    expect(text).toContain('SKILL.md');
    expect(text).toContain('references/tone.md');
    assertNoContentPayload(text);
  });

  it('carries a business failure as a NORMAL result with an honest, non-error first line', async () => {
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits: [] }),
      read: async () => ({ ok: false, error: 'pc_not_found' }),
      suggest: async () => ({ ok: true }),
      inspectProjectSkillPackage: async () => ({ ok: false, error: 'pskill_payload_too_large', message: 'File assets/blob.bin exceeds maximum of 1024 bytes' }),
    };
    const result = await handleInspectProjectSkill(makeCtx(() => facade), { sourcePath: '/Users/u/big.zip' });
    expect(result.isError).toBe(false);
    const text = textOf(result);
    const firstLine = text.split('\n')[0]!;
    expect(firstLine.startsWith('Error:')).toBe(false);
    expect(firstLine.startsWith('[ERROR]')).toBe(false);
    expect(firstLine).toContain('没有通过检查');
    expect(text).toContain('pskill_payload_too_large');
    assertNoContentPayload(text);
  });
});

describe('handleInstallProjectSkill (POO-331 S2)', () => {
  const baseFacade = (install: (input: { sourcePath: string }) => Promise<ProjectSkillInstallResult>): ProjectContextFacade => ({
    search: async () => ({ degraded: false, hits: [] }),
    read: async () => ({ ok: false, error: 'pc_not_found' }),
    suggest: async () => ({ ok: true }),
    installProjectSkill: install,
  });

  it('fails closed when the facade is missing or lacks the method', async () => {
    expect((await handleInstallProjectSkill(makeCtx(), { sourcePath: '/x' })).isError).toBe(true);
    expect((await handleInstallProjectSkill(makeCtx(() => null), { sourcePath: '/x' })).isError).toBe(true);
  });

  it('success: one relatable sentence (skill name + file count), no paths or internal words', async () => {
    let called = 0;
    const facade = baseFacade(async () => {
      called += 1;
      return { ok: true, status: 'installed', skillName: '接口核对清单', fileCount: 6 };
    });

    const result = await handleInstallProjectSkill(makeCtx(() => facade), { sourcePath: '/Users/u/Downloads/api-check.zip' });
    expect(result.isError).toBe(false);
    expect(called).toBe(1);

    const text = textOf(result);
    const firstLine = text.split('\n')[0]!;
    expect(firstLine.startsWith('Error:')).toBe(false);
    expect(firstLine.startsWith('[ERROR]')).toBe(false);
    expect(firstLine).toContain('接口核对清单');
    expect(firstLine).toContain('6');
    // No internal words: no absolute path, no channel/tool jargon in the line
    // the model is meant to relay.
    expect(firstLine).not.toContain('/Users/u');
    expect(firstLine).not.toContain('sourcePath');
    expect(firstLine).not.toContain('slug');
    expect(firstLine).not.toContain('pskill');
    assertNoContentPayload(text);
  });

  function makeConflictResult(): ProjectSkillInstallResult {
    return {
      ok: true,
      status: 'conflict',
      skillName: '接口核对清单',
      fileCount: 6,
      existingSkillName: '接口核对清单',
      existingSkillVersion: 3,
      canDirectEdit: false,
      suggestedSlug: 'release-notes-2',
      decision: {
        appDecisionVersion: 1 as const,
        kind: 'skill_conflict' as const,
        transferId: 'dt-test-1',
        projectName: '测试项目',
        manifest: { kind: 'skill_package' as const, name: '接口核对清单', fileCount: 6, totalBytes: 4096 },
        allowedOptionIds: ['overwrite', 'rename', 'cancel'],
        canDirectEdit: false,
        existingSkillName: '接口核对清单',
        existingSkillVersion: 3,
        suggestedSlug: 'release-notes-2',
        followUp: { rename: { required: true, maxChars: 256 }, note: { required: true, maxChars: 500 } },
      },
    };
  }

  it('conflict WITHOUT an asking channel: honest stop, nothing installed, no marker line', async () => {
    const facade = baseFacade(async () => makeConflictResult());
    const result = await handleInstallProjectSkill(makeCtx(() => facade), { sourcePath: '/Users/u/Downloads/api-check.zip' });
    expect(result.isError).toBe(false);
    const text = textOf(result);
    const firstLine = text.split('\n')[0]!;
    expect(firstLine.startsWith('Error:')).toBe(false);
    expect(firstLine).toContain('已有同名技能');
    expect(firstLine).toContain('未安装');
    expect(text).toContain('decision_channel_unavailable');
    expect(text).not.toContain('CHAT_TRANSFER_RESULT_V1');
    assertNoContentPayload(text);
  });

  it('conflict WITH the asking channel: awaits the durable handoff, then returns the awaiting_user CHAT_TRANSFER_RESULT_V1 snapshot', async () => {
    const facade = baseFacade(async () => makeConflictResult());
    const decisions: Array<{ transferId: string; generation: number }> = [];
    const ctx = makeCtx(() => facade);
    (ctx.callbacks as unknown as Record<string, unknown>).onAppDecisionRequested = (decision: { transferId: string }, generation: number) => {
      decisions.push({ transferId: decision.transferId, generation });
    };

    const result = await handleInstallProjectSkill(ctx, { sourcePath: '/Users/u/Downloads/api-check.zip' });
    expect(result.isError).toBe(false);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]!.transferId).toBe('dt-test-1');

    const text = textOf(result);
    const firstLine = text.split('\n')[0]!;
    expect(firstLine.startsWith('Error:')).toBe(false);
    expect(firstLine).toContain('已有同名技能');
    expect(firstLine).toContain('输入区');
    const markerLine = text.split('\n').find(line => line.startsWith('CHAT_TRANSFER_RESULT_V1 '));
    expect(markerLine).toBeDefined();
    const payload = JSON.parse(markerLine!.slice('CHAT_TRANSFER_RESULT_V1 '.length)) as Record<string, unknown>;
    expect(payload.v).toBe(1);
    expect(payload.transferId).toBe('dt-test-1');
    expect(payload.kind).toBe('install');
    expect(payload.status).toBe('awaiting_user');
    const conflict = payload.conflict as Record<string, unknown>;
    expect(conflict.existingName).toBe('接口核对清单');
    expect(conflict.existingVersion).toBe(3);
    expect(conflict.canDirectEdit).toBe(false);
    expect(conflict.suggestedSlug).toBe('release-notes-2');
    assertNoContentPayload(text);
  });

  it('conflict with a REJECTED handoff (mutex/persist failure): tool error, no awaiting snapshot left behind', async () => {
    const facade = baseFacade(async () => makeConflictResult());
    const ctx = makeCtx(() => facade);
    (ctx.callbacks as unknown as Record<string, unknown>).onAppDecisionRequested = () => {
      throw new Error('App decision rejected: another question is already awaiting the user');
    };

    const result = await handleInstallProjectSkill(ctx, { sourcePath: '/Users/u/Downloads/api-check.zip' });
    expect(result.isError).toBe(true);
    const text = textOf(result);
    expect(text).toContain('another question is already awaiting');
    expect(text).not.toContain('CHAT_TRANSFER_RESULT_V1');
    assertNoContentPayload(text);
  });

  it('business failure: honest normal-result first line, never an auto-retry hint', async () => {
    const facade = baseFacade(async () => ({ ok: false, error: 'pskill_invalid_package', message: 'SKILL.md is missing at the package root' }));
    const result = await handleInstallProjectSkill(makeCtx(() => facade), { sourcePath: '/Users/u/broken.zip' });
    expect(result.isError).toBe(false);
    const text = textOf(result);
    const firstLine = text.split('\n')[0]!;
    expect(firstLine.startsWith('Error:')).toBe(false);
    expect(firstLine.startsWith('error:')).toBe(false);
    expect(firstLine.startsWith('[ERROR]')).toBe(false);
    expect(firstLine).toContain('没有装上');
    expect(text).toContain('pskill_invalid_package');
    assertNoContentPayload(text);
  });
});
