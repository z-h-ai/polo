/**
 * POO-486 U1 — the local-folder data plane bridge (Electron main only).
 *
 * The ONE FolderConnectorDriver instance is shared by:
 * - the connectors:* RPC handlers (the probe connect flow), and
 * - the session tools' ConnectorToolsDataPlane (folderRead/folderSearch/
 *   folderConnected/folderResolveForUpload behind the per-call facade
 *   server-side).
 *
 * The data plane is what server-core's SessionManager holds (set once at
 * boot via setConnectorToolsDataPlane) — server-core never touches the
 * folder fs itself and never reads the connector store directly; every
 * authorization judgment (which folder is connected, where its root is,
 * whether a path stays inside it) stays in this main-process module.
 */

import { readConnectorInstances } from '@polo-ai/shared/connectors/storage'
import type { ConnectorToolsDataPlane } from '@polo-ai/server-core/project-context/connector-tools'
import { app } from 'electron'
import {
  FolderConnectorDriver,
  type ConnectedFolderRoot,
  type FolderSearchHit,
} from './folder-driver'

let driverInstance: FolderConnectorDriver | null = null

/** The process-wide driver (connect handlers + data plane share it). */
export function getFolderConnectorDriver(): FolderConnectorDriver {
  if (!driverInstance) {
    driverInstance = new FolderConnectorDriver({
      // The fixed folders always follow the OS's CURRENT system paths.
      getPath: (name) => app.getPath(name),
    })
  }
  return driverInstance
}

/** Test seam: drop the shared instance so a test can inject a fake driver. */
export function resetFolderConnectorDriverForTests(): void {
  driverInstance = null
}

/**
 * Every folder instance of THIS account+space that is currently connected
 * AND has a resolvable root. A missing scope or ANY read failure answers an
 * empty list — the eligibility gate fails closed (probe failure reads NOT
 * connected, never fail open).
 */
export function connectedFolderRoots(accountId: string, productSpaceId: string): ConnectedFolderRoot[] {
  if (!accountId || !productSpaceId) return []
  try {
    return getFolderConnectorDriver().connectedRoots(readConnectorInstances(accountId, productSpaceId))
  } catch {
    return []
  }
}

/**
 * Is ANY folder bundle of THIS account+space currently connected? (The four
 * folders share the ONE connector-tools visibility flag — each tool call
 * re-judges its own roots behind the facade.)
 */
export function isAnyFolderConnected(accountId: string, productSpaceId: string): boolean {
  return connectedFolderRoots(accountId, productSpaceId).length > 0
}

// ----------------------------------------------------------------------
// Model-facing text composition
// ----------------------------------------------------------------------

/** One line per connected root, so the model can address the others too. */
function formatRootsLine(roots: readonly ConnectedFolderRoot[]): string {
  const names: Record<ConnectedFolderRoot['connectorId'], string> = {
    'folder-downloads': '下载',
    'folder-desktop': '桌面',
    'folder-documents': '文稿',
    'folder-custom': '自定义',
  }
  return `已连接的文件夹：${roots.map(root => `${names[root.connectorId]} ${root.root}`).join('；')}`
}

const FOLDER_NOT_CONNECTED_MESSAGE = '当前会话的空间还没有连接文件夹。你可以在连接器页面连接「下载 / 桌面 / 文稿 / 其他文件夹」后再试一次。'
const FOLDER_PATH_OUTSIDE_MESSAGE = '这个路径不在已连接的文件夹范围内。只能读取已连接文件夹里的内容，请给出已连接文件夹内的路径。'
const FOLDER_PATH_VANISHED_MESSAGE = '找不到这个路径（文件或文件夹可能已被移动、删除，或无权访问）。'
/**
 * POO-486 P1-7: EPERM/EACCES on a CONNECTED root is the OS authorization
 * (macOS TCC) saying no — say the fix, not the errno: the user can grant it
 * in 系统设置 → 隐私与安全性 → 文件与文件夹.
 */
const FOLDER_PATH_NO_PERMISSION_MESSAGE = '系统没有允许访问这个文件夹：请在 系统设置 → 隐私与安全性 → 文件与文件夹（或完全磁盘访问权限）里允许 Polo 访问该文件夹，然后重试。'

/**
 * The server-core bridge. Every method re-reads the CURRENT store state and
 * re-resolves the roots — nothing caches the connected verdict, so a
 * disconnect mid-session stops resolving on the next call. Returns only the
 * U1 FOLDER half of the plane — the boot composes it with the Feishu half
 * (feishu-data-plane.ts).
 */
export function createFolderConnectorDataPlane(): Pick<
  ConnectorToolsDataPlane,
  'folderConnected' | 'folderRead' | 'folderSearch' | 'folderResolveForUpload'
> {
  const driver = getFolderConnectorDriver()

  return {
    folderConnected: ({ accountId, productSpaceId }) => isAnyFolderConnected(accountId, productSpaceId),

    async folderRead({ accountId, productSpaceId, path: rawPath }) {
      const roots = connectedFolderRoots(accountId, productSpaceId)
      if (roots.length === 0) return { ok: false, error: FOLDER_NOT_CONNECTED_MESSAGE }
      const resolved = driver.resolveWithinRoots(roots, rawPath)
      if (!resolved) return { ok: false, error: FOLDER_PATH_OUTSIDE_MESSAGE }
      try {
        // A directory listing answers directly; files re-check the REAL path
        // first so a planted symlink cannot smuggle a read outside the root.
        const statRoot = driver.rootDirectoryStat(resolved.absolutePath, resolved.root.root)
        if (statRoot.isDirectory) {
          const { entries, truncated } = driver.listDirectory(statRoot.realPath)
          const lines = [
            formatRootsLine(roots),
            `目录 ${statRoot.realPath}${truncated ? `（仅前 ${entries.length} 项）` : ''}：`,
            ...entries.map((entry) => {
              const size = typeof entry.sizeBytes === 'number' ? `（${entry.sizeBytes} 字节）` : ''
              return `- ${entry.name}${entry.type === 'directory' ? '/' : ''}${size}`
            }),
            truncated ? '（条目过多，已截断。可以用更具体的子目录路径继续查看。）' : '',
          ]
          return { ok: true, text: lines.filter(line => line !== '').join('\n') }
        }
        const real = driver.realpathContained(resolved.absolutePath, resolved.root.root)
        if (!real) return { ok: false, error: FOLDER_PATH_VANISHED_MESSAGE }
        const result = driver.readFile(real)
        if (result.kind === 'too_large') {
          return {
            ok: false,
            error: `这个文件太大（${result.sizeBytes} 字节，上限 50MB），无法直接读取。可以用 connector_folder_search 搜索其中的内容，或用 connector_folder_put_to_library 把它放进资料库。`,
          }
        }
        if (result.kind === 'binary') {
          return {
            ok: true,
            text: [
              formatRootsLine(roots),
              `文件 ${result.path}（${result.sizeBytes} 字节）是二进制文件，无法以文本形式读取。`,
              '如需归档，可以用 connector_folder_put_to_library 把它放进资料库。',
            ].join('\n'),
          }
        }
        const header = `文件 ${result.path}（${result.sizeBytes} 字节）：`
        const body = result.truncated
          ? `${result.content}\n…（内容过长，只显示了前一部分。如需完整归档，用 connector_folder_put_to_library 把它放进资料库。）`
          : result.content
        return { ok: true, text: `${formatRootsLine(roots)}\n${header}\n${body}` }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code
        if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: false, error: FOLDER_PATH_VANISHED_MESSAGE }
        if (code === 'EACCES' || code === 'EPERM') return { ok: false, error: FOLDER_PATH_NO_PERMISSION_MESSAGE }
        return { ok: false, error: '读取文件夹内容时出现问题，请稍后再试。' }
      }
    },

    async folderSearch({ accountId, productSpaceId, path: rawPath, query }) {
      const roots = connectedFolderRoots(accountId, productSpaceId)
      if (roots.length === 0) return { ok: false, error: FOLDER_NOT_CONNECTED_MESSAGE }
      const resolved = driver.resolveWithinRoots(roots, rawPath)
      if (!resolved) return { ok: false, error: FOLDER_PATH_OUTSIDE_MESSAGE }
      try {
        const statRoot = driver.rootDirectoryStat(resolved.absolutePath, resolved.root.root)
        // Search runs over the REAL directory (symlink escapes re-checked);
        // a file start path searches its parent is intentionally refused —
        // the walk expects a directory.
        if (!statRoot.isDirectory) return { ok: false, error: '搜索路径需要是一个文件夹。' }
        const hits: FolderSearchHit[] = driver.searchSubtree(resolved.root, statRoot.realPath, query)
        if (hits.length === 0) {
          return { ok: true, text: `${formatRootsLine(roots)}\n在 ${statRoot.realPath} 里没有找到与「${query}」匹配的文件名或文本内容。` }
        }
        const lines = [
          formatRootsLine(roots),
          `在 ${statRoot.realPath} 里找到 ${hits.length} 条结果：`,
          ...hits.map((hit, index) => {
            const parts = [`${index + 1}. ${hit.relativePath}（${hit.matchKind === 'name' ? '文件名匹配' : '内容匹配'}）`]
            if (hit.snippet) parts.push(`   ${hit.snippet}`)
            parts.push(`   读取全文：connector_folder_read path="${hit.path}"`)
            return parts.join('\n')
          }),
        ]
        return { ok: true, text: lines.join('\n') }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code
        if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: false, error: FOLDER_PATH_VANISHED_MESSAGE }
        if (code === 'EACCES' || code === 'EPERM') return { ok: false, error: FOLDER_PATH_NO_PERMISSION_MESSAGE }
        return { ok: false, error: '搜索文件夹内容时出现问题，请稍后再试。' }
      }
    },

    async folderResolveForUpload({ accountId, productSpaceId, path: rawPath }) {
      const roots = connectedFolderRoots(accountId, productSpaceId)
      if (roots.length === 0) return { ok: false, error: FOLDER_NOT_CONNECTED_MESSAGE }
      const resolved = driver.resolveWithinRoots(roots, rawPath)
      if (!resolved) return { ok: false, error: FOLDER_PATH_OUTSIDE_MESSAGE }
      try {
        const real = driver.realpathContained(resolved.absolutePath, resolved.root.root)
        if (!real) return { ok: false, error: FOLDER_PATH_VANISHED_MESSAGE }
        const stat = driver.uploadFileStat(real)
        if (!stat) return { ok: false, error: FOLDER_PATH_VANISHED_MESSAGE }
        if (stat.sizeBytes > 50 * 1024 * 1024) {
          return { ok: false, error: '这个文件太大（上限 50MB），资料库放不下。' }
        }
        return {
          ok: true,
          filePath: real,
          fileName: stat.fileName,
          sizeBytes: stat.sizeBytes,
          folderDirName: resolved.root.dirName,
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code
        if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: false, error: FOLDER_PATH_VANISHED_MESSAGE }
        return { ok: false, error: '无法读取这个文件，请确认后重试。' }
      }
    },
  }
}

export type { ConnectedFolderRoot, FolderSearchHit }
