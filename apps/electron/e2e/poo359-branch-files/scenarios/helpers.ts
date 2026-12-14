/**
 * Shared helpers for the POO-359 harness scenarios. Not registry entries —
 * imported by scenario files only.
 */
import { join, dirname, relative, sep } from 'node:path'
import { readdirSync, readFileSync, writeFileSync, mkdirSync, statSync, existsSync } from 'node:fs'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import { readSessionHeader } from '@polo-ai/shared/sessions'
import type { ScenarioContext, SourceSessionInput } from './types'

export const delay = (ms = 100) => new Promise<void>(r => setTimeout(r, ms))

export async function until(probe: () => unknown | Promise<unknown>, ms = 20000): Promise<void> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try { if (await probe()) return } catch {}
    await delay(80)
  }
  throw new Error(`Timeout after ${ms}ms waiting for: ${probe.toString().slice(0, 160)}`)
}

/** The file:read RPC channel id (the real production channel). */
export const FILE_READ = RPC_CHANNELS.file.READ

/** A real 1×1 png — content bytes for image-ish fixtures. */
export const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')
export const ZIP_BYTES = Buffer.from('PK\x05\x06' + '\0'.repeat(22), 'binary') // empty zip EOCD

/** The BRFE-01 口径 source content: all five content dirs, Chinese names,
 * nested subdirs, genui-apps layout. `sessionDir` spellings inside message
 * content must match getSessionPath exactly (join(wsRoot,'sessions',id)). */
export function standardContentFiles(sessionDir: string): NonNullable<SourceSessionInput['contentDirs']> {
  return {
    data: [
      { path: 'data/报告.md', content: '# POO359 源会话报告\n\n原始内容（源目录）\n' },
      { path: 'data/图片 一.png', content: PNG_1PX },
      { path: 'data/sub/嵌套/深層.md', content: '深层嵌套文件内容\n' },
      { path: 'data/genui-apps/gapp-359/index.html', content: '<!doctype html><html><body><h1>POO359 genui app</h1></body></html>\n' },
    ],
    attachments: [
      { path: 'attachments/附件-说明.txt', content: '附件说明内容\n' },
    ],
    plans: [
      { path: 'plans/计划-主.md', content: '# 主计划\n- 步骤一\n- 步骤二\n' },
    ],
    long_responses: [
      { path: 'long_responses/lr-001.md', content: '# 长回复 001\n\n' + '内容行\n'.repeat(50) },
    ],
    downloads: [
      { path: 'downloads/下载 包.zip', content: ZIP_BYTES },
    ],
  }
}

/** The message lines: absolute SOURCE paths embedded raw (no portable
 * tokens) — exactly the shape the branch path-remap rewrites. m2 is the
 * branch point (m3 stays behind). */
export function standardMessages(sessionDir: string): Array<Record<string, unknown>> {
  return [
    {
      id: 'm1',
      type: 'user',
      role: 'user',
      content: `请看一下 ${sessionDir}/data/报告.md 并总结`,
      timestamp: Date.now() - 2000,
    },
    {
      id: 'm2',
      type: 'tool',
      role: 'assistant',
      toolName: 'generate_app',
      content: `已生成文档，包含图片 ${sessionDir}/data/图片 一.png 与页面 ${sessionDir}/data/genui-apps/gapp-359/index.html`,
      timestamp: Date.now() - 1000,
    },
    {
      id: 'm3',
      type: 'tool',
      role: 'assistant',
      toolName: 'save_attachment',
      content: `附件已保存到 ${sessionDir}/attachments/附件-说明.txt`,
      timestamp: Date.now(),
    },
  ]
}

/** The branch cut message id used across the standard fixtures. */
export const BRANCH_CUT_MESSAGE_ID = 'm2'

/** Hand-write the standard source session (five dirs + embedded absolute
 * paths) into `workspaceRoot/sessions/<sessionId>` and return its dir. */
export function writeStandardSource(ctx: ScenarioContext, input: {
  workspaceRoot: string
  sessionId: string
  header?: Record<string, unknown>
  messages?: Array<Record<string, unknown>>
  contentDirs?: SourceSessionInput['contentDirs']
}): { sessionDir: string; sourceDir: string } {
  const sessionDir = join(input.workspaceRoot, 'sessions', input.sessionId)
  return ctx.writeSourceSession({
    workspaceRoot: input.workspaceRoot,
    sessionId: input.sessionId,
    header: input.header,
    messages: input.messages ?? standardMessages(sessionDir),
    contentDirs: input.contentDirs ?? standardContentFiles(sessionDir),
  })
}

/** The standard branch pair used by BRFE-02/05/08: hand-written source + a
 * REAL SessionManager branch. */
export async function makeStandardBranchPair(ctx: ScenarioContext, suffix: string): Promise<{
  workspaceRoot: string
  sourceDir: string
  branch: Awaited<ReturnType<ScenarioContext['branch']>>
}> {
  const workspaceRoot = ctx.makeTestRoot(`ws-${suffix}`)
  const sessionId = `sess-src-${suffix}`
  const { sourceDir } = writeStandardSource(ctx, { workspaceRoot, sessionId })
  const branch = await ctx.branch({ workspaceRoot, sourceSessionId: sessionId, branchFromMessageId: BRANCH_CUT_MESSAGE_ID })
  return { workspaceRoot, sourceDir, branch }
}

/** Relative file list below a dir (regular files only — symlinks listed as
 * `link:<rel>` so scenarios can assert their absence explicitly). */
export function walkEntries(dir: string, prefix = ''): Array<{ rel: string; kind: 'file' | 'dir' | 'link' }> {
  const out: Array<{ rel: string; kind: 'file' | 'dir' | 'link' }> = []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const rel = prefix ? `${prefix}${sep}${entry.name}` : entry.name
    if (entry.isSymbolicLink()) out.push({ rel, kind: 'link' })
    else if (entry.isDirectory()) {
      out.push({ rel, kind: 'dir' })
      out.push(...walkEntries(join(dir, entry.name), rel))
    } else if (entry.isFile()) out.push({ rel, kind: 'file' })
  }
  return out
}

export function walkFiles(dir: string): string[] {
  return walkEntries(dir).filter(e => e.kind === 'file').map(e => e.rel)
}

export function fileBytes(dir: string, rel: string): Buffer {
  return readFileSync(join(dir, rel))
}

/** Add `sdkSessionId` to an EXISTING session.jsonl header on disk (the
 * BRFE-08 stand-in for "the parent had one turn"). */
export function stampHeaderSdkSessionId(sessionDir: string, sdkSessionId: string): void {
  const file = join(sessionDir, 'session.jsonl')
  const lines = readFileSync(file, 'utf8').split('\n')
  const header = JSON.parse(lines[0]!) as Record<string, unknown>
  header.sdkSessionId = sdkSessionId
  lines[0] = JSON.stringify(header)
  writeFileSync(file, lines.join('\n'))
}

/** Read a session dir's header stamps (assertion aid). */
export function headerStamps(sessionDir: string): Record<string, unknown> {
  return readSessionHeader(join(sessionDir, 'session.jsonl')) as unknown as Record<string, unknown>
}

/** Copy a directory tree (real files only) — assertion aid for BRFE-07. */
export function seedFiles(base: string, files: Array<{ path: string; content: string | Buffer }>): void {
  for (const file of files) {
    const target = join(base, file.path)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, file.content)
  }
}

/** File size helper for cap fixtures. */
export function fileSize(path: string): number {
  return statSync(path).size
}

/** Escape a path for RegExp embedding (embedded-path scan assertions). */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Absolute session-dir paths embedded in a JSON payload (scan). The match
 * stops at the enclosing JSON string terminator (`"`) or a markdown-link
 * bracket — NOT at whitespace (中文文件名带空格). */
export function scanEmbeddedPaths(json: string, dir: string): string[] {
  const re = new RegExp(escapeRegExp(dir) + '/[^"\\]\\n]+', 'g')
  const seen = new Set<string>()
  for (const match of json.match(re) ?? []) seen.add(match.replace(/[)\s]+$/, ''))
  return [...seen]
}

export const exists = existsSync
export const relPathOf = (dir: string, target: string) => relative(dir, target)
