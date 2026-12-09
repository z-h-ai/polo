/**
 * POO-304 U1 (D7) — the `polo-file://` reference links in project tool output.
 *
 * Pins, at the handler boundary:
 * - every project_context_search hit line carries the ready-to-use markdown
 *   link in the NAME position (asset → `polo-file://project/…`, entry →
 *   `polo-file://entry/…`, `?v=` always present);
 * - every project_context_read output carries the `链接：[…](…)` line right
 *   after its head line, for all three result kinds (entry / text / original);
 * - the PC_REFS_V1 trailing line is BYTE-FOR-BYTE the pre-POO-304 shape — no
 *   link fields, same key order, same 3999-char budget pressure (D7: the
 *   renderer builds its own links from kind/id/version);
 * - link TEXT escapes `[` / `]` and ids get the contract encoding
 *   (encodeURIComponent + `( ) ! * '`).
 * Run per-file: `bun test ./packages/session-tools-core/src/handlers/project-context-links.test.ts`
 */

import { describe, it, expect } from 'bun:test'
import {
  handleProjectContextSearch,
  handleProjectContextRead,
} from './project-context.ts'
import type { ProjectContextFacade } from '../project-context-types.ts'
import type { SessionToolContext } from '../context.ts'

function makeCtx(facade: ProjectContextFacade | null): SessionToolContext {
  return {
    sessionId: 'test-session',
    workspacePath: '/tmp/test-workspace',
    get sourcesPath() { return '/tmp/test-workspace/sources'; },
    get skillsPath() { return '/tmp/test-workspace/skills'; },
    plansFolderPath: '/tmp/test-workspace/plans',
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
    callbacks: {
      onPlanSubmitted: () => {},
      onAuthRequest: () => {},
    },
    ...(facade ? { getProjectContext: () => facade } : {}),
  } as SessionToolContext;
}

function textOf(result: { content: Array<{ text?: string }> }): string {
  return (result.content[0] as { text: string }).text;
}

const HIT_FIXTURE = [
  {
    kind: 'asset' as const,
    id: 'ast-需求 01',
    version: 2,
    name: '需求说明.md',
    layer: 'fact' as const,
    text: '第一段内容',
    score: 0.9,
  },
  {
    kind: 'entry' as const,
    id: 'ent-9',
    version: 4,
    name: '排期约定',
    layer: 'fact' as const,
    text: '条目正文',
    score: 0.8,
  },
]

describe('project_context_search — hit-name markdown links (D7)', () => {
  it('replaces each hit name with a polo-file markdown link', async () => {
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits: HIT_FIXTURE }),
      read: async () => { throw new Error('not used'); },
    } as unknown as ProjectContextFacade
    const result = await handleProjectContextSearch(makeCtx(facade), { query: '需求', scope: 'files' })
    const output = textOf(result as { content: Array<{ text?: string }> })

    // Asset hit: ［layer｜文件 vN］[name](polo-file://project/<encoded id>?v=2) ｜ snippet
    expect(output).toContain(`［事实｜文件 v2］[需求说明.md](polo-file://project/${encodeURIComponent('ast-需求 01')}?v=2) ｜ 第一段内容`)
    // Entry hit
    expect(output).toContain('［事实｜条目］[排期约定](polo-file://entry/ent-9?v=4) ｜ 条目正文')
  })

  it('escapes [ and ] in link text and keeps the title-only degrade linked', async () => {
    const facade: ProjectContextFacade = {
      search: async () => ({
        degraded: false,
        hits: [{ kind: 'entry', id: 'e1', version: 1, name: '备注[草稿]与[终稿]', layer: 'fact', text: 'x'.repeat(50_000), score: 1 }],
      }),
      read: async () => { throw new Error('not used'); },
    } as unknown as ProjectContextFacade
    const result = await handleProjectContextSearch(makeCtx(facade), { query: '备注', scope: 'facts' })
    const output = textOf(result as { content: Array<{ text?: string }> })

    // The oversize body degrades; even the TITLE-only line keeps the link with
    // escaped brackets in its text.
    expect(output).toContain('［事实｜条目］[备注\\[草稿\\]与\\[终稿\\]](polo-file://entry/e1?v=1)')
  })

  it('appends the byte-for-byte pre-POO-304 PC_REFS_V1 line (no link fields, D7)', async () => {
    const facade: ProjectContextFacade = {
      search: async () => ({ degraded: false, hits: HIT_FIXTURE }),
      read: async () => { throw new Error('not used'); },
    } as unknown as ProjectContextFacade
    const result = await handleProjectContextSearch(makeCtx(facade), { query: '需求', scope: 'files' })
    const output = textOf(result as { content: Array<{ text?: string }> })
    const lines = output.split('\n')
    const refsLine = lines[lines.length - 1]!

    // Hand-written expectation: the exact serialized items shape the
    // pre-POO-304 code produced (key order kind,id,version,name,layer,via).
    const expected = 'PC_REFS_V1 {"items":[{"kind":"asset","id":"ast-需求 01","version":2,"name":"需求说明.md","layer":"fact","via":"search"},{"kind":"entry","id":"ent-9","version":4,"name":"排期约定","layer":"fact","via":"search"}]}'
    expect(refsLine).toBe(expected)
    // The reference line carries NO polo-file links — its 3999-char budget
    // pressure is unchanged (D7).
    expect(refsLine).not.toContain('polo-file')
    expect(refsLine).not.toContain('链接')
    expect(refsLine.length).toBeLessThan(4000)
  })
})

describe('project_context_read — the 链接 line after the head line (D7)', () => {
  it('entry read: second line is 链接：[标题](polo-file://entry/<id>?v=<版本>)', async () => {
    const facade: ProjectContextFacade = {
      search: async () => { throw new Error('not used'); },
      read: async () => ({
        ok: true as const,
        kind: 'entry' as const,
        version: 4,
        title: '排期约定',
        body: '条目正文内容',
        source: null,
        status: 'active' as const,
      }),
    } as unknown as ProjectContextFacade
    const result = await handleProjectContextRead(makeCtx(facade), { entryId: 'ent-9' })
    const lines = textOf(result as { content: Array<{ text?: string }> }).split('\n')

    expect(lines[0]).toBe('［事实条目］排期约定（v4）')
    expect(lines[1]).toBe('链接：[排期约定](polo-file://entry/ent-9?v=4)')
  })

  it('text read: second line is the asset link; the id gets the contract encoding', async () => {
    const facade: ProjectContextFacade = {
      search: async () => { throw new Error('not used'); },
      read: async () => ({
        ok: true as const,
        kind: 'text' as const,
        version: 2,
        name: '需求说明.md',
        layer: 'fact' as const,
        content: '第一页内容',
        nextOffset: null,
      }),
    } as unknown as ProjectContextFacade
    const result = await handleProjectContextRead(makeCtx(facade), { assetId: 'ast (1)!?' })
    const lines = textOf(result as { content: Array<{ text?: string }> }).split('\n')

    expect(lines[0]).toBe('需求说明.md（v2）')
    // encodeURIComponent + ( ) ! * ' — the SAME encoding the shared
    // buildPoloFileLink uses, so the link parses on the client.
    expect(lines[1]).toBe(`链接：[需求说明.md](polo-file://project/ast%20%281%29%21%3F?v=2)`)
  })

  it('original read: the link line rides after the lead line', async () => {
    const facade: ProjectContextFacade = {
      search: async () => { throw new Error('not used'); },
      read: async () => ({
        ok: true as const,
        kind: 'original' as const,
        version: 3,
        name: '方案汇报.pptx',
        layer: 'material' as const,
        path: '/tmp/project/方案汇报.pptx',
        reused: true,
      }),
    } as unknown as ProjectContextFacade
    const result = await handleProjectContextRead(makeCtx(facade), { assetId: 'ast-3' })
    const lines = textOf(result as { content: Array<{ text?: string }> }).split('\n')

    // POO-304 (FP-24): the lead line uses the 下载 wording (was 取到本机).
    expect(lines[0]).toBe('已下载到项目文件夹：')
    expect(lines[1]).toBe('链接：[方案汇报.pptx](polo-file://project/ast-3?v=3)')
    expect(lines[2]).toBe('/tmp/project/方案汇报.pptx')
  })
})
