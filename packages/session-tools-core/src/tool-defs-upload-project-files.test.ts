// POO-332 T3 — upload_project_files: the STRICT schema (locations only —
// 1..50 absolute paths, no boolean confirmation flags, no content fields) and
// the handler's three honest outcomes (terminal marker snapshot, structured
// awaiting decision, business failure — never "Error:"-led).
import { describe, expect, it } from 'bun:test'
import { UploadProjectFilesArgsSchema, UPLOAD_PROJECT_FILES_TOOL_NAME, PROJECT_CONTEXT_TOOL_NAMES, PROJECT_CONTEXT_TOOL_NAME_SET } from './project-context-types.ts';
import { handleUploadProjectFiles } from './handlers/project-context.ts';
import { buildChatTransferToolResult, parseChatTransferResultMarker, CHAT_TRANSFER_RESULT_V1 } from './chat-transfer-types.ts';
import type { ProjectContextFacade, UploadProjectFilesResult } from './project-context-types.ts';
import type { SessionToolContext } from './context.ts';

function makeCtx(facade: ProjectContextFacade | null): SessionToolContext {
  return {
    sessionId: 'sess-1',
    workspacePath: '/ws',
    sourcesPath: '/ws/sources',
    skillsPath: '/ws/skills',
    plansFolderPath: '/ws/plans',
    callbacks: {},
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
    getProjectContext: () => facade,
  } as unknown as SessionToolContext
}

function facadeReturning(result: UploadProjectFilesResult): ProjectContextFacade {
  return {
    search: async () => ({ degraded: true, hits: [] }),
    read: async () => ({ ok: false, error: 'pc_service_unavailable' }),
    suggest: async () => ({ ok: true }),
    uploadProjectFiles: async () => result,
  }
}


function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map(block => (block.type === 'text' ? block.text ?? '' : '')).join('')
}

describe('POO-332 T3: upload_project_files schema strictness', () => {
  it('rejects MORE than 50 paths (P13)', () => {
    const paths = Array.from({ length: 51 }, (_, index) => `/tmp/f${index}.md`)
    expect(UploadProjectFilesArgsSchema.safeParse({ paths }).success).toBe(false)
    expect(UploadProjectFilesArgsSchema.safeParse({ paths: paths.slice(0, 50) }).success).toBe(true)
  })

  it('rejects an EMPTY path list', () => {
    expect(UploadProjectFilesArgsSchema.safeParse({ paths: [] }).success).toBe(false)
    expect(UploadProjectFilesArgsSchema.safeParse({}).success).toBe(false)
  })

  it('rejects RELATIVE and tilde paths (absolute only)', () => {
    expect(UploadProjectFilesArgsSchema.safeParse({ paths: ['relative/file.md'] }).success).toBe(false)
    expect(UploadProjectFilesArgsSchema.safeParse({ paths: ['./x.md'] }).success).toBe(false)
    expect(UploadProjectFilesArgsSchema.safeParse({ paths: ['~/notes.md'] }).success).toBe(false)
  })

  it('rejects unknown keys (no boolean confirmation, no content fields)', () => {
    expect(UploadProjectFilesArgsSchema.safeParse({ paths: ['/tmp/a.md'], confirm: true }).success).toBe(false)
    expect(UploadProjectFilesArgsSchema.safeParse({ paths: ['/tmp/a.md'], content_base64: 'AAAA' }).success).toBe(false)
    expect(UploadProjectFilesArgsSchema.safeParse({ paths: ['/tmp/a.md'], replace: true }).success).toBe(false)
  })

  it('trims and accepts exactly one absolute path', () => {
    const parsed = UploadProjectFilesArgsSchema.safeParse({ paths: ['  /tmp/a.md  '] })
    expect(parsed.success).toBe(true)
    if (parsed.success) expect(parsed.data.paths).toEqual(['/tmp/a.md'])
  })

  it('the tool name is the THIRD chat-side write tool in the ONE project list', () => {
    expect(PROJECT_CONTEXT_TOOL_NAMES).toContain(UPLOAD_PROJECT_FILES_TOOL_NAME)
    expect(PROJECT_CONTEXT_TOOL_NAME_SET.has(UPLOAD_PROJECT_FILES_TOOL_NAME)).toBe(true)
    // Plan D11-T3: inspect → install → upload (the third new write tool).
    expect(PROJECT_CONTEXT_TOOL_NAMES.indexOf('install_project_skill')).toBeLessThan(PROJECT_CONTEXT_TOOL_NAMES.indexOf(UPLOAD_PROJECT_FILES_TOOL_NAME))
  })
})

describe('POO-332 T3: handleUploadProjectFiles outcomes', () => {
  it('direct execution: first line + CHAT_TRANSFER_RESULT_V1 marker with done rows', async () => {
    const payload = {
      v: 1 as const,
      transferId: 'ct-1',
      kind: 'upload' as const,
      status: 'done' as const,
      total: 2,
      done: 2,
      failed: 0,
      skipped: 0,
      retryable: false,
      rows: [
        { n: 'a.md', s: 3, t: 'done', a: 'as-a', av: 1 },
        { n: 'b.md', s: 3, t: 'done', a: 'as-b', av: 1 },
      ],
    }
    const result = await handleUploadProjectFiles(makeCtx(facadeReturning({ ok: true, status: 'uploaded', jobId: 'ct-1', payload, firstLine: '已把 2 个文件传入项目文件库。' })), { paths: ['/tmp/a.md', '/tmp/b.md'] })
    expect(result.isError).toBeFalsy()
    const text = resultText(result)
    const headLine = text.split('\n')[0] ?? ''
    expect(headLine).toBe('已把 2 个文件传入项目文件库。')
    expect(headLine.startsWith('Error:')).toBe(false)
    expect(headLine.startsWith('error:')).toBe(false)
    expect(headLine.startsWith('[ERROR]')).toBe(false)
    const parsed = parseChatTransferResultMarker(text)
    expect(parsed?.status).toBe('done')
    expect(parsed?.rows?.[0]).toMatchObject({ n: 'a.md', t: 'done', a: 'as-a', av: 1 })
    // No file content ever rides the result.
    expect(text).not.toMatch(/base64/i)
    expect(text.length).toBeLessThanOrEqual(16_000)
  })

  it('awaiting decision: the marker carries the decision kind, options and conflict bindings', async () => {
    const payload = {
      v: 1 as const,
      transferId: 'dt-1',
      kind: 'upload' as const,
      status: 'awaiting_user' as const,
      total: 2,
      done: 0,
      failed: 0,
      skipped: 0,
      decisionKind: 'file_conflict' as const,
      allowedOptionIds: ['replace', 'create', 'cancel'],
      fileConflicts: [{ name: '报告.md', assetId: 'as-1', revision: 4 }],
      rows: [{ n: '报告.md', t: 'conflict' }],
    }
    const decision = {
      appDecisionVersion: 1 as const,
      kind: 'file_conflict' as const,
      transferId: 'dt-1',
      projectName: 'P',
      manifest: { kind: 'file_batch' as const, name: '报告.md', fileCount: 1, totalBytes: 3 },
      allowedOptionIds: ['replace', 'create', 'cancel'],
      conflicts: [{ name: '报告.md', assetId: 'as-1', revision: 4 }],
    }
    const ctx = makeCtx(facadeReturning({ ok: true, status: 'awaiting_user', transferId: 'dt-1', decision, payload, firstLine: '项目文件库里已有 1 个同名文件…' }))
    // The host asks channel is present (POO-332 T4 wires the handoff); a
    // host WITHOUT the channel gets the honest decision_channel_unavailable
    // stop instead of an awaiting marker.
    ;(ctx.callbacks as unknown as Record<string, unknown>).onAppDecisionRequested = () => { }
    const result = await handleUploadProjectFiles(ctx, { paths: ['/tmp/报告.md'] })
    const text = resultText(result)
    const parsed = parseChatTransferResultMarker(text)
    expect(parsed?.status).toBe('awaiting_user')
    expect(parsed?.decisionKind).toBe('file_conflict')
    expect(parsed?.allowedOptionIds).toEqual(['replace', 'create', 'cancel'])
    expect(parsed?.fileConflicts).toEqual([{ name: '报告.md', assetId: 'as-1', revision: 4 }])
    // The line fits the producer budget with the row intact.
    const markerLine = text.split('\n').find(line => line.startsWith(CHAT_TRANSFER_RESULT_V1)) ?? ''
    expect(markerLine!.length).toBeLessThan(8_000)
    void buildChatTransferToolResult
  })

  it('POO-332 T4: the awaiting decision hands the DATA-ONLY decision to onAppDecisionRequested with the turn generation', async () => {
    const decision = {
      appDecisionVersion: 1 as const,
      kind: 'upload_confirm' as const,
      transferId: 'dt-handoff-1',
      projectName: 'P',
      manifest: { kind: 'file_batch' as const, name: '报告.md', fileCount: 1, totalBytes: 3 },
      allowedOptionIds: ['upload', 'cancel'],
    }
    const payload = {
      v: 1 as const,
      transferId: 'dt-handoff-1',
      kind: 'upload' as const,
      status: 'awaiting_user' as const,
      total: 1,
      done: 0,
      failed: 0,
      skipped: 0,
      decisionKind: 'upload_confirm' as const,
      allowedOptionIds: ['upload', 'cancel'],
    }
    const calls: Array<{ decision: unknown; generation: number }> = []
    const ctx = makeCtx(facadeReturning({ ok: true, status: 'awaiting_user', transferId: 'dt-handoff-1', decision, payload, firstLine: '等待确认…' }))
    ;(ctx.callbacks as unknown as Record<string, unknown>).onAppDecisionRequested = (d: unknown, g: number) => {
      calls.push({ decision: d, generation: g })
    }
    ;(ctx as unknown as Record<string, unknown>).getTurnGeneration = () => 7
    const result = await handleUploadProjectFiles(ctx, { paths: ['/tmp/报告.md'] })
    expect(result.isError).toBeFalsy()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.generation).toBe(7)
    // Data-only: identity never rides the decision (main process stamps it).
    expect((calls[0]?.decision as Record<string, unknown>)).not.toHaveProperty('requestId')
    expect((calls[0]?.decision as Record<string, unknown>).transferId).toBe('dt-handoff-1')
    const parsed = parseChatTransferResultMarker(resultText(result))
    expect(parsed?.status).toBe('awaiting_user')
    expect(parsed?.decisionKind).toBe('upload_confirm')
  })

  it('POO-332 T4: a rejected handoff (mutex/persist failure) surfaces as a tool error with NO awaiting marker', async () => {
    const decision = {
      appDecisionVersion: 1 as const,
      kind: 'upload_confirm' as const,
      transferId: 'dt-handoff-2',
      projectName: 'P',
      manifest: { kind: 'file_batch' as const, name: '报告.md', fileCount: 1, totalBytes: 3 },
      allowedOptionIds: ['upload', 'cancel'],
    }
    const payload = {
      v: 1 as const,
      transferId: 'dt-handoff-2',
      kind: 'upload' as const,
      status: 'awaiting_user' as const,
    }
    const ctx = makeCtx(facadeReturning({ ok: true, status: 'awaiting_user', transferId: 'dt-handoff-2', decision, payload, firstLine: '等待确认…' }))
    ;(ctx.callbacks as unknown as Record<string, unknown>).onAppDecisionRequested = () => {
      throw new Error('another question is already awaiting the user')
    }
    const result = await handleUploadProjectFiles(ctx, { paths: ['/tmp/报告.md'] })
    expect(result.isError).toBe(true)
    expect(parseChatTransferResultMarker(resultText(result))).toBeNull()
    expect(resultText(result)).not.toContain('awaiting_user')
  })

  it('POO-332 T4: no asking channel → an honest stop (nothing of the decided items uploaded)', async () => {
    const decision = {
      appDecisionVersion: 1 as const,
      kind: 'upload_confirm' as const,
      transferId: 'dt-handoff-3',
      projectName: 'P',
      manifest: { kind: 'file_batch' as const, name: '报告.md', fileCount: 1, totalBytes: 3 },
      allowedOptionIds: ['upload', 'cancel'],
    }
    const payload = {
      v: 1 as const,
      transferId: 'dt-handoff-3',
      kind: 'upload' as const,
      status: 'awaiting_user' as const,
    }
    const result = await handleUploadProjectFiles(
      makeCtx(facadeReturning({ ok: true, status: 'awaiting_user', transferId: 'dt-handoff-3', decision, payload, firstLine: '等待确认…' })),
      { paths: ['/tmp/报告.md'] },
    )
    expect(result.isError).toBeFalsy()
    const text = resultText(result)
    expect(parseChatTransferResultMarker(text)).toBeNull()
    expect(text).toContain('decision_channel_unavailable')
    expect(text).toContain('没有上传')
  })

  it('business failure: honest first line, never Error-led, no retry hint', async () => {
    const result = await handleUploadProjectFiles(makeCtx(facadeReturning({ ok: false, error: 'transfer_already_running', message: '这个会话已有一个上传任务在进行，等它结束后再试' })), { paths: ['/tmp/a.md'] })
    const text = resultText(result)
    expect(result.isError).toBeFalsy()
    const firstLine = text.split('\n')[0] ?? ''
    expect(firstLine.startsWith('Error:')).toBe(false)
    expect(firstLine.startsWith('error:')).toBe(false)
    expect(firstLine.startsWith('[ERROR]')).toBe(false)
    expect(firstLine).toContain('没有上传任何文件')
    expect(text.toLowerCase()).not.toContain('retry the tool')
  })

  it('missing facade fails closed', async () => {
    const result = await handleUploadProjectFiles(makeCtx(null), { paths: ['/tmp/a.md'] })
    expect(result.isError).toBe(true)
  })
})
