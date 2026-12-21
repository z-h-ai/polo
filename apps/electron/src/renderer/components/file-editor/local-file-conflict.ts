/**
 * POO-450 review P1-10: conflict resolutions for LOCAL (non-project) files.
 *
 * The PROJECT-file three-option lives in useProjectFileSync (server
 * versions + CAS revisions). A local file's conflict comes from the write
 * pipeline's baseRev check (`file:writeText` → conflict) reported to the
 * registry: the disk bytes moved under this editor's unwritten content
 * (someone else — or an applied assistant edit — wrote the file). The
 * assistant-version card offers:
 *
 * - 保留我的并合并 — 磁盘为准重放我的 op: a three-way merge with the disk
 *   bytes as THEIRS, the editor's content as MINE and the last written
 *   baseline as the merge BASE; the merged content is written back against
 *   the CURRENT disk rev (CAS) and becomes the clean baseline;
 * - 用助手的版本 — adopt the disk bytes as the clean baseline (mine dropped);
 * - 两份都留 — fork MY content beside the file (「（我的版本）」, numbered
 *   「（我的版本 2）」… when the name exists — P2: never a silent overwrite)
 *   and then adopt the disk bytes.
 *
 * Every resolution clears the registry conflict report on success; a failed
 * step keeps the card up with its structured reason.
 */

import type { FileEditRequest, FileEditResponse } from '@polo-ai/shared/protocol'
import type { FileEditorFormat } from './file-selection'
import * as fileEditorRegistry from './fileEditorRegistry'
import { runThreeWayMerge } from './merge-three-way-client'

export type LocalConflictResolution =
  | { status: 'resolved' }
  | { status: 'failed'; reason: 'read-failed' | 'write-failed' | 'fork-failed' | 'conflict' }

export interface LocalConflictBridge {
  fileEdit(request: FileEditRequest): Promise<FileEditResponse>
  fileWriteText(input: {
    path: string
    content: string
    baseRev?: string
    eol?: 'lf' | 'crlf'
    bom?: boolean
    reason: 'self-save' | 'ai-edit' | 'undo' | 'restore' | 'merge' | 'revert'
    origin?: { kind: 'user' | 'assistant'; toolUseId?: string }
    sessionId?: string
  }): Promise<{ status: string; rev?: string; currentRev?: string }>
}

let bridgeForTests: LocalConflictBridge | null = null

/** Swap the bridge in tests; null restores window.electronAPI. */
export function setLocalConflictBridgeForTests(bridge: LocalConflictBridge | null): void {
  bridgeForTests = bridge
}

function bridge(): LocalConflictBridge {
  if (bridgeForTests) return bridgeForTests
  const api = (window as unknown as { electronAPI?: unknown }).electronAPI as
    | (Partial<LocalConflictBridge> & Record<string, unknown>)
    | undefined
  if (!api || typeof api.fileEdit !== 'function' || typeof api.fileWriteText !== 'function') {
    throw new Error('file-editor: electronAPI local-conflict surface is unavailable')
  }
  return api as LocalConflictBridge
}

/** P1-11: the session this file's writes answer for (null when unbound). */
function sessionIdOf(realPath: string): string | undefined {
  return fileEditorRegistry.getSessionId(realPath) ?? undefined
}

/**
 * P2: the first FREE fork name beside the file — 「（我的版本）」, then
 * 「（我的版本 2）」, … Two copies must never silently overwrite each other.
 * The renderer cannot stat, so the pipeline's describe answers existence.
 */
async function findAvailableForkPath(realPath: string): Promise<string | null> {
  const slash = realPath.replaceAll('\\', '/')
  const dot = slash.lastIndexOf('.')
  const stem = dot > slash.lastIndexOf('/') ? slash.slice(0, dot) : slash
  const ext = dot > slash.lastIndexOf('/') ? slash.slice(dot) : ''
  for (let n = 1; n < 50; n++) {
    const candidate = n === 1 ? `${stem}（我的版本）${ext}` : `${stem}（我的版本 ${n}）${ext}`
    try {
      const response = await bridge().fileEdit({ op: 'describe', path: candidate })
      if (response.op !== 'describe') return null
      if (response.result.kind === 'missing') return candidate
    } catch {
      return null
    }
  }
  return null
}

/** Read the CURRENT disk bytes (theirs) — null when the read fails. */
async function readDisk(realPath: string): Promise<{ content: string; rev: string | null; eol: 'lf' | 'crlf'; bom: boolean } | null> {
  try {
    const response = await bridge().fileEdit({ op: 'readText', path: realPath })
    if (response.op !== 'readText' || response.result.status !== 'ok') return null
    return {
      content: response.result.content,
      rev: response.result.rev,
      eol: response.result.eol,
      bom: response.result.bom,
    }
  } catch {
    return null
  }
}

async function writeMerged(
  realPath: string,
  content: string,
  disk: { rev: string | null; eol: 'lf' | 'crlf'; bom: boolean },
): Promise<{ ok: true; rev: string | null } | { ok: false }> {
  try {
    const sessionId = sessionIdOf(realPath)
    const write = await bridge().fileWriteText({
      path: realPath,
      content,
      ...(disk.rev ? { baseRev: disk.rev } : {}),
      eol: disk.eol,
      bom: disk.bom,
      reason: 'merge',
      origin: { kind: 'user' },
      ...(sessionId ? { sessionId } : {}),
    })
    if (write.status !== 'written') return { ok: false }
    return { ok: true, rev: write.rev ?? null }
  } catch {
    return { ok: false }
  }
}

/**
 * 保留我的并合并 — the disk bytes stay authoritative for conflicts (磁盘为
 * 准), my non-conflicting edits replay on top; the merged bytes are written
 * back CAS-against-disk and adopted as the clean baseline.
 */
export async function resolveLocalConflictKeepMineAndMerge(
  realPath: string,
  format: FileEditorFormat,
): Promise<LocalConflictResolution> {
  const disk = await readDisk(realPath)
  if (!disk) return { status: 'failed', reason: 'read-failed' }
  const baseline = fileEditorRegistry.getWrittenBaseline(realPath)
  const mine = fileEditorRegistry.getPendingContent(realPath) ?? baseline?.content ?? null
  if (mine === null) return { status: 'failed', reason: 'read-failed' }
  // Non-text formats carry no replayable edits — the disk version wins.
  const textLike = format === 'markdown' || format === 'text'
  let mergedContent = disk.content
  if (textLike && mine !== disk.content) {
    const merged = await runThreeWayMerge(baseline?.content ?? disk.content, mine, disk.content)
    mergedContent = merged.status === 'merged' ? merged.content : mine
  }
  const written = await writeMerged(realPath, mergedContent, disk)
  if (!written.ok) return { status: 'failed', reason: 'write-failed' }
  fileEditorRegistry.resyncWrittenBaseline(realPath, {
    content: mergedContent,
    rev: written.rev,
    eol: disk.eol,
    bom: disk.bom,
  })
  fileEditorRegistry.clearConflict(realPath)
  return { status: 'resolved' }
}

/** 用助手的版本 — adopt the disk bytes; my unwritten content is dropped. */
export async function resolveLocalConflictUseTheirs(realPath: string): Promise<LocalConflictResolution> {
  const disk = await readDisk(realPath)
  if (!disk) return { status: 'failed', reason: 'read-failed' }
  fileEditorRegistry.resyncWrittenBaseline(realPath, {
    content: disk.content,
    rev: disk.rev,
    eol: disk.eol,
    bom: disk.bom,
  })
  fileEditorRegistry.clearConflict(realPath)
  return { status: 'resolved' }
}

/** 两份都留 — fork MY content beside the file (numbered, never overwrite),
 * then adopt the disk bytes. */
export async function resolveLocalConflictKeepBoth(realPath: string): Promise<LocalConflictResolution> {
  const mine = fileEditorRegistry.getPendingContent(realPath)
    ?? fileEditorRegistry.getWrittenBaseline(realPath)?.content
    ?? null
  if (mine === null) return { status: 'failed', reason: 'read-failed' }
  const forkPath = await findAvailableForkPath(realPath)
  if (!forkPath) return { status: 'failed', reason: 'fork-failed' }
  const meta = fileEditorRegistry.getWriteMeta(realPath)
  try {
    const sessionId = sessionIdOf(realPath)
    const write = await bridge().fileWriteText({
      path: forkPath,
      content: mine,
      eol: meta.eol,
      bom: meta.bom,
      reason: 'merge',
      origin: { kind: 'user' },
      ...(sessionId ? { sessionId } : {}),
    })
    if (write.status !== 'written') return { status: 'failed', reason: 'fork-failed' }
  } catch {
    return { status: 'failed', reason: 'fork-failed' }
  }
  return resolveLocalConflictUseTheirs(realPath)
}
