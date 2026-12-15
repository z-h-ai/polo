// POO-261 C7 / D12 — the renderer-side PC_REFS_V1 parser, pinned by fixed
// fixtures. The literals here are the TWIN of what the producer
// (session-tools-core `buildProjectRefsLine`, pinned in its own
// tool-defs-project-context.test.ts) writes: if either side drifts, one of
// the two fixture suites goes red. The parser itself must never import
// session-tools-core at runtime (红线③) — these tests import NOTHING from it.
import { describe, expect, it } from 'bun:test'
import { isProjectRefsToolName, parseProjectRefs, type ProjectRefSourceMessage } from '../project-refs'

// Fixed fixture lines — byte-for-byte what the search/read tools append.
const SEARCH_LINE
  = 'PC_REFS_V1 {"items":[{"kind":"asset","id":"a-1","version":3,"name":"需求说明.md","layer":"fact","via":"search"},{"kind":"entry","id":"e-1","version":2,"name":"部署 SOP","layer":"fact","via":"search"}]}'
const READ_LINE
  = 'PC_REFS_V1 {"items":[{"kind":"asset","id":"a-1","version":3,"name":"需求说明.md","layer":"fact","via":"read"}]}'
const MATERIAL_LINE
  = 'PC_REFS_V1 {"items":[{"kind":"asset","id":"a-2","version":1,"name":"会议记录.docx","layer":"material","via":"search"}]}'
// POO-376 review P1-2 — the line tools' twins: a grep hit rides via 'search'
// (truthful), a read_lines read rides via 'read'.
const GREP_LINE
  = 'PC_REFS_V1 {"items":[{"kind":"asset","id":"a-3","version":7,"name":"外科药学教材.docx","layer":"material","via":"search"}]}'
const READ_LINES_LINE
  = 'PC_REFS_V1 {"items":[{"kind":"asset","id":"a-3","version":7,"name":"外科药学教材.docx","layer":"material","via":"read"}]}'

function toolMessage(content: string, patch: Partial<ProjectRefSourceMessage> = {}): ProjectRefSourceMessage {
  return { type: 'tool', status: 'completed', toolName: 'project_context_search', content, ...patch }
}

describe('parseProjectRefs — fixture-pinned parsing (POO-261 C7)', () => {
  it('parses a valid trailing marker line from a completed search tool message', () => {
    const result = parseProjectRefs([toolMessage(`［事实｜条目］部署 SOP｜正文片段\n${SEARCH_LINE}`)])
    expect(result.count).toBe(2)
    expect(result.items).toEqual([
      { kind: 'asset', id: 'a-1', version: 3, name: '需求说明.md', layer: 'fact', via: 'search' },
      { kind: 'entry', id: 'e-1', version: 2, name: '部署 SOP', layer: 'fact', via: 'search' },
    ])
  })

  it('reads the read-tool twin fixture too (bare and MCP-prefixed names)', () => {
    const bare = parseProjectRefs([toolMessage(`已读取。\n${READ_LINE}`, { toolName: 'project_context_read' })])
    expect(bare.count).toBe(1)
    expect(bare.items[0].via).toBe('read')
    const mcp = parseProjectRefs([toolMessage(`已读取。\n${READ_LINE}`, { toolName: 'mcp__session__project_context_read' })])
    expect(mcp.count).toBe(1)
  })

  it('ignores a malformed JSON line (bad line → no refs from that message)', () => {
    const result = parseProjectRefs([toolMessage('正文\nPC_REFS_V1 {"items":[{"kind":"asset"')])
    expect(result.count).toBe(0)
    expect(result.items).toEqual([])
  })

  it('ignores a marker line whose items are missing or not an array', () => {
    expect(parseProjectRefs([toolMessage('正文\nPC_REFS_V1 {}')]).count).toBe(0)
    expect(parseProjectRefs([toolMessage('正文\nPC_REFS_V1 {"items":"nope"}')]).count).toBe(0)
  })

  it('ignores items with wrong-shaped fields (id/version/layer/via guards)', () => {
    const bad = 'PC_REFS_V1 {"items":[{"kind":"asset","id":"","version":0,"name":"x","layer":"fact","via":"read"},{"kind":"asset","id":"ok","version":1,"name":"y","layer":"weird","via":"read"}]}'
    expect(parseProjectRefs([toolMessage(`正文\n${bad}`)]).count).toBe(0)
  })

  it('skips non-tool messages, other tools, and non-completed statuses', () => {
    const content = `正文\n${SEARCH_LINE}`
    expect(parseProjectRefs([{ type: 'intermediate', status: 'completed', content }]).count).toBe(0)
    expect(parseProjectRefs([{ role: 'assistant', status: 'completed', content }]).count).toBe(0)
    expect(parseProjectRefs([toolMessage(content, { toolName: 'Bash' })]).count).toBe(0)
    expect(parseProjectRefs([toolMessage(content, { status: 'running' })]).count).toBe(0)
    expect(parseProjectRefs([toolMessage('', { status: 'completed' })]).count).toBe(0)
    expect(parseProjectRefs(undefined).count).toBe(0)
  })

  it('a message without the marker contributes nothing (old sessions stay clean)', () => {
    expect(parseProjectRefs([toolMessage('［事实｜文件 v3］需求说明.md｜片段')]).count).toBe(0)
  })

  it('the marker is only trusted inside the LAST 4000 characters', () => {
    // The marker more than 4000 chars BEFORE the end (e.g. more output
    // followed it) is out of the window → nothing parses.
    const buried = `${SEARCH_LINE}\n${'x'.repeat(5000)}`
    expect(parseProjectRefs([toolMessage(buried)]).count).toBe(0)
    // A marker inside the window parses even after a long body.
    const inside = `${'x'.repeat(5000)}\n中段\n${SEARCH_LINE}`
    expect(parseProjectRefs([toolMessage(inside)]).count).toBe(2)
  })

  it('dedupes across messages by kind+id and keeps the first-seen fields', () => {
    const result = parseProjectRefs([
      toolMessage(`第一次\n${SEARCH_LINE}`),
      toolMessage(`第二次\n${READ_LINE}`, { toolName: 'project_context_read' }),
    ])
    expect(result.count).toBe(2)
    expect(result.items.find(item => item.id === 'a-1')?.via).toBe('read')
  })

  it('a via clash upgrades to read even when read came first', () => {
    const result = parseProjectRefs([
      toolMessage(`读\n${READ_LINE}`, { toolName: 'project_context_read' }),
      toolMessage(`搜\n${SEARCH_LINE}`),
    ])
    expect(result.count).toBe(2)
    expect(result.items.find(item => item.id === 'a-1')?.via).toBe('read')
  })

  it('caps the merged list at 100 items', () => {
    // Four realistic-size lines (40 items each — the producer line must stay
    // inside the 4000-char tail window), 140 unique ids → merged cap 100.
    const makeLine = (offset: number, count: number): string => `PC_REFS_V1 ${JSON.stringify({
      items: Array.from({ length: count }, (_, i) => ({
        kind: 'asset', id: `a${offset + i}`, version: 1, name: `f${offset + i}.md`, layer: 'material', via: 'search',
      })),
    })}`
    const messages = [0, 40, 80, 120].map(offset => toolMessage(`正文\n${makeLine(offset, 40)}`))
    const result = parseProjectRefs(messages)
    expect(result.count).toBe(100)
    // First-seen order wins: the first 100 unique ids are kept.
    expect(result.items[99].id).toBe('a99')
  })

  it('merges material-layer file items alongside fact items', () => {
    const result = parseProjectRefs([
      toolMessage(`正文\n${SEARCH_LINE}`),
      toolMessage(`另一轮检索\n${MATERIAL_LINE}`),
    ])
    expect(result.count).toBe(3)
    expect(result.items.find(item => item.id === 'a-2')).toEqual({
      kind: 'asset', id: 'a-2', version: 1, name: '会议记录.docx', layer: 'material', via: 'search',
    })
  })
})

describe('isProjectRefsToolName', () => {
  it('accepts the bare and MCP-prefixed search/read names', () => {
    expect(isProjectRefsToolName('project_context_search')).toBe(true)
    expect(isProjectRefsToolName('project_context_read')).toBe(true)
    expect(isProjectRefsToolName('mcp__session__project_context_search')).toBe(true)
    expect(isProjectRefsToolName('mcp__session__project_context_read')).toBe(true)
    expect(isProjectRefsToolName('project_context_suggest')).toBe(false)
    expect(isProjectRefsToolName('Bash')).toBe(false)
    expect(isProjectRefsToolName(undefined)).toBe(false)
  })

  it('accepts the POO-376 line tools too (bare and MCP-prefixed, review P1-2)', () => {
    expect(isProjectRefsToolName('project_context_grep')).toBe(true)
    expect(isProjectRefsToolName('project_context_read_lines')).toBe(true)
    expect(isProjectRefsToolName('mcp__session__project_context_grep')).toBe(true)
    expect(isProjectRefsToolName('mcp__session__project_context_read_lines')).toBe(true)
    expect(isProjectRefsToolName('mcp__session__upload_project_files')).toBe(false)
  })
})

describe('POO-376 line tools reach the「参考了」set (review P1-2)', () => {
  it('a completed project_context_grep message produces reference entries', () => {
    const result = parseProjectRefs([
      toolMessage(`［资料｜文件 v7］[外科药学教材.docx](polo-file://project/a-3?v=7) 行 11-13：\n行12｜抗胆碱药慎用于前列腺增生患者\n${GREP_LINE}`, { toolName: 'project_context_grep' }),
    ])
    expect(result.count).toBe(1)
    expect(result.items[0]).toEqual({
      kind: 'asset', id: 'a-3', version: 7, name: '外科药学教材.docx', layer: 'material', via: 'search',
    })
  })

  it('a completed project_context_read_lines message produces reference entries (via read)', () => {
    const result = parseProjectRefs([
      toolMessage(`行11｜术前用药需要评估\n${READ_LINES_LINE}`, { toolName: 'project_context_read_lines' }),
    ])
    expect(result.count).toBe(1)
    expect(result.items[0].via).toBe('read')
  })

  it('both line tools answer under the MCP-prefixed names too', () => {
    const result = parseProjectRefs([
      toolMessage(`命中\n${GREP_LINE}`, { toolName: 'mcp__session__project_context_grep' }),
      toolMessage(`行11｜正文\n${READ_LINES_LINE}`, { toolName: 'mcp__session__project_context_read_lines' }),
    ])
    expect(result.count).toBe(1)
    expect(result.items[0].via).toBe('read') // the read_lines read upgrades the clash
  })

  it('grep hits merge into the same「参考了」set as search/read results', () => {
    const result = parseProjectRefs([
      toolMessage(`检索\n${SEARCH_LINE}`),
      toolMessage(`行级命中\n${GREP_LINE}`, { toolName: 'project_context_grep' }),
      toolMessage(`读取\n${READ_LINE}`, { toolName: 'project_context_read' }),
    ])
    expect(result.count).toBe(3)
    expect(result.items.find(item => item.id === 'a-3')).toEqual({
      kind: 'asset', id: 'a-3', version: 7, name: '外科药学教材.docx', layer: 'material', via: 'search',
    })
    expect(result.items.find(item => item.id === 'a-1')?.via).toBe('read')
  })

  it('a running (not completed) grep message contributes nothing', () => {
    const result = parseProjectRefs([
      toolMessage(`命中\n${GREP_LINE}`, { toolName: 'project_context_grep', status: 'running' }),
    ])
    expect(result.count).toBe(0)
  })
})
