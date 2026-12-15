import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  fetchProjectFileToLocal,
  lookupProjectFileLocal,
  registerProjectFileLocalCopy,
  resolveSessionProjectLocalDir,
  setProjectContextFetchBodyForTests,
  setProjectContextLocalRootForTests,
  setProjectContextRegistryDirForTests,
  setProjectFolderAssignedNotifier,
} from '../local-files'

/**
 * POO-261 C6 / PF-13 — the on-device project folder (`local-files.ts`):
 * trusted-side path components under `~/Polo/项目文件/<空间>/<项目>/`,
 * registry-version-only reuse (an Agent-edited copy is NEVER clobbered while
 * the server version is unchanged), version upgrades overwrite atomically,
 * same-name files get distinct fixed paths, illegal characters are cleaned,
 * overlong names keep their extension, a corrupt registry is rebuilt, and a
 * poisoned path cannot escape the project folder.
 *
 * Every test pins the local root AND the registry dir to throwaway temp
 * directories via the module's test seams; the byte transport is a
 * deterministic in-memory stream (same seam pattern as the admin-client
 * download-root tests).
 */

const SPACE_ID = 'space-abc'
const PROJECT_ID = 'project-1'
const SPACE_NAME = '测试企业空间'
const PROJECT_NAME = '示例项目'

let tempRoot = ''
let tempRegistry = ''

/** Deterministic byte transport + grant provider for one payload. */
function stubBytes(bytes: string, urlSeen: { value: string } | null = null): void {
  const encoder = new TextEncoder()
  const payload = encoder.encode(bytes)
  let sent = false
  setProjectContextFetchBodyForTests(async (url) => {
    if (urlSeen) urlSeen.value = url
    sent = false
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          controller.enqueue(payload.slice())
          sent = true
        } else {
          controller.close()
        }
      },
    })
  })
}

const noopFetchDownload = async () => ({ url: 'grant-url' })

function baseInput(overrides: Partial<Parameters<typeof fetchProjectFileToLocal>[0]> = {}): Parameters<typeof fetchProjectFileToLocal>[0] {
  return {
    productSpaceId: SPACE_ID,
    projectId: PROJECT_ID,
    spaceName: SPACE_NAME,
    projectName: PROJECT_NAME,
    assetId: 'asset-1',
    version: 1,
    fileName: '需求说明.md',
    checksumSha256: null,
    fetchDownload: noopFetchDownload,
    ...overrides,
  }
}

/**
 * POO-304 (D5): the fetch result is now a UNION (saved | needs-confirm).
 * None of the stubs in THIS file carry a `sizeBytes` grant, so every case
 * runs straight through the saved shape — assert that once, centrally, so
 * the per-case assertions keep reading `.path` / `.reused` unchanged.
 */
async function fetchSaved(input: Parameters<typeof fetchProjectFileToLocal>[0]): Promise<{ path: string; reused: boolean }> {
  const result = await fetchProjectFileToLocal(input)
  if (result.status !== 'saved') throw new Error(`expected the saved shape, got ${JSON.stringify(result)}`)
  return result
}

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(tmpdir(), 'pc-local-root-'))
  tempRegistry = await mkdtemp(path.join(tmpdir(), 'pc-local-registry-'))
  setProjectContextLocalRootForTests(tempRoot)
  setProjectContextRegistryDirForTests(tempRegistry)
  stubBytes('BYTES v1')
})

/** The REAL root (macOS /tmp → /private/tmp symlink) the module resolves to
 * before any containment judgment — all path assertions compare against it. */
async function realRoot(): Promise<string> {
  const { realpath } = await import('node:fs/promises')
  return realpath(tempRoot)
}

afterEach(() => {
  setProjectContextLocalRootForTests(null)
  setProjectContextRegistryDirForTests(null)
  setProjectContextFetchBodyForTests(null)
  setProjectFolderAssignedNotifier(null)
  return rm(tempRoot, { recursive: true, force: true }).then(() => rm(tempRegistry, { recursive: true, force: true }))
})

async function registryRaw(): Promise<string> {
  return readFile(path.join(tempRegistry, `${SPACE_ID}.json`), 'utf8')
}

describe('fetchProjectFileToLocal (PF-13)', () => {
  it('lands the file under <root>/<空间名>/<项目名>/ and records the registry', async () => {
    const result = await fetchSaved(baseInput())
    expect(result.reused).toBe(false)
    expect(result.path.startsWith(await realRoot())).toBe(true)
    expect(result.path.includes(SPACE_NAME)).toBe(true)
    expect(result.path.includes(PROJECT_NAME)).toBe(true)
    expect(path.basename(result.path)).toBe('需求说明.md')
    const content = await readFile(result.path, 'utf8')
    expect(content).toBe('BYTES v1')
    const registry = JSON.parse(await registryRaw()) as { spaceFolder: string; projects: Record<string, { folder: string; files: Record<string, { path: string; version: number }> }> }
    expect(registry.spaceFolder).toBe(SPACE_NAME)
    expect(registry.projects[PROJECT_ID]?.folder).toBe(PROJECT_NAME)
    expect(registry.projects[PROJECT_ID]?.files['asset-1']?.path).toBe(result.path)
    expect(registry.projects[PROJECT_ID]?.files['asset-1']?.version).toBe(1)
  })

  it('the SAME version reuses the local copy without downloading', async () => {
    const first = await fetchSaved(baseInput())
    const urlSeen = { value: '' }
    stubBytes('SHOULD NEVER LAND', urlSeen)
    const second = await fetchSaved(baseInput({ fetchDownload: async () => ({ url: 'never' }) }))
    expect(second.reused).toBe(true)
    expect(second.path).toBe(first.path)
    expect(urlSeen.value).toBe('')
    // The local copy is untouched.
    expect(await readFile(first.path, 'utf8')).toBe('BYTES v1')
  })

  it('a NEWER version overwrites the SAME fixed path atomically and updates the registry version', async () => {
    const first = await fetchSaved(baseInput({ version: 1 }))
    stubBytes('BYTES v2')
    const second = await fetchSaved(baseInput({ version: 2 }))
    expect(second.reused).toBe(false)
    expect(second.path).toBe(first.path)
    expect(await readFile(second.path, 'utf8')).toBe('BYTES v2')
    const registry = JSON.parse(await registryRaw()) as { projects: Record<string, { files: Record<string, { version: number }> }> }
    expect(registry.projects[PROJECT_ID]?.files['asset-1']?.version).toBe(2)
    // No .part debris survives a successful publish.
    const siblings = await mkdirStatSiblings(second.path)
    expect(siblings.some(name => name.endsWith('.part'))).toBe(false)
  }, 20000)

  it('an Agent-edited local copy is NOT clobbered while the server version is unchanged (version-only judgment)', async () => {
    const first = await fetchSaved(baseInput())
    // The Agent edits the local copy in place — no content hash is consulted.
    await writeFile(first.path, 'AGENT EDIT', 'utf8')
    const again = await fetchSaved(baseInput({ version: 1 }))
    expect(again.reused).toBe(true)
    expect(await readFile(first.path, 'utf8')).toBe('AGENT EDIT')
  })

  it('a vanished local copy re-downloads to the SAME fixed path (registry assignment survives)', async () => {
    const first = await fetchSaved(baseInput())
    await rm(first.path)
    const again = await fetchSaved(baseInput())
    expect(again.reused).toBe(false)
    expect(again.path).toBe(first.path)
  })

  it('a deleted project file keeps its local copy semantics: nothing here deletes on registration gaps', async () => {
    const first = await fetchSaved(baseInput())
    // A DIFFERENT asset fetched later never touches the first file.
    stubBytes('other')
    await fetchSaved(baseInput({ assetId: 'asset-2', fileName: '需求说明.md' }))
    expect(await readFile(first.path, 'utf8')).toBe('BYTES v1')
    await stat(first.path)
  })

  it('same-name files get DISTINCT fixed paths with the asset-id suffix', async () => {
    const first = await fetchSaved(baseInput({ assetId: 'aaaaaaaa-1111', fileName: '同名.txt' }))
    const second = await fetchSaved(baseInput({ assetId: 'bbbbbbbb-2222', fileName: '同名.txt' }))
    expect(path.basename(first.path)).toBe('同名.txt')
    expect(path.basename(second.path)).toBe('同名 (bbbbbbbb).txt')
    expect(first.path).not.toBe(second.path)
    // The assignment is FIXED: refetching the second asset reuses its path.
    const again = await fetchSaved(baseInput({ assetId: 'bbbbbbbb-2222', fileName: '同名.txt' }))
    expect(again.path).toBe(second.path)
    expect(again.reused).toBe(true)
  })

  it('illegal characters are cleaned: separators become spaces, control chars vanish, NFC applies', async () => {
    const result = await fetchSaved(baseInput({ fileName: 'a/b\\c:d*e?f"g<h>i|j  k.txt' }))
    expect(path.basename(result.path)).toBe('a b c d e f g h i j k.txt')
    // Path traversal through the display name is impossible.
    expect(result.path.startsWith(path.join(await realRoot(), SPACE_NAME, PROJECT_NAME))).toBe(true)
  })

  it('Windows reserved names gain the underscore prefix', async () => {
    const result = await fetchSaved(baseInput({ fileName: 'con.txt' }))
    expect(path.basename(result.path)).toBe('_con.txt')
  })

  it('an overlong file name truncates the MAIN name and keeps the extension (UTF-8 ≤200 bytes)', async () => {
    const longName = `${'文'.repeat(150)}.pdf`
    expect(Buffer.byteLength(longName, 'utf8')).toBeGreaterThan(200)
    const result = await fetchSaved(baseInput({ fileName: longName }))
    const base = path.basename(result.path)
    expect(Buffer.byteLength(base, 'utf8')).toBeLessThanOrEqual(200)
    expect(base.endsWith('.pdf')).toBe(true)
    // No U+FFFD garbage from a mid-codepoint cut, and the stem lost only
    // whole characters (196-byte budget = 65 whole 3-byte chars + '.pdf').
    expect(base).not.toContain('\uFFFD')
    expect(base.length).toBe(65 + 4)
  })

  it('a corrupt registry file is rebuilt instead of failing the fetch', async () => {
    await mkdir(tempRegistry, { recursive: true })
    await writeFile(path.join(tempRegistry, `${SPACE_ID}.json`), '{not json at all', 'utf8')
    const result = await fetchSaved(baseInput())
    expect(result.reused).toBe(false)
    // The rewritten registry is valid JSON with the new record.
    const registry = JSON.parse(await registryRaw()) as { projects: Record<string, { files: Record<string, unknown> }> }
    expect(registry.projects[PROJECT_ID]?.files['asset-1']).toBeTruthy()
  })

  it('a structurally corrupt registry (wrong types) reads as empty and is re-assigned cleanly', async () => {
    await mkdir(tempRegistry, { recursive: true })
    await writeFile(
      path.join(tempRegistry, `${SPACE_ID}.json`),
      JSON.stringify({ spaceFolder: 42, projects: { x: { folder: null, files: { y: { path: 7, version: 'no' } } } } }),
      'utf8',
    )
    const result = await fetchSaved(baseInput())
    expect(result.reused).toBe(false)
    const registry = JSON.parse(await registryRaw()) as { spaceFolder: string }
    expect(registry.spaceFolder).toBe(SPACE_NAME)
  })

  it('a poisoned registry path cannot escape the project folder (fail closed, record dropped)', async () => {
    const first = await fetchSaved(baseInput())
    // Corrupt the record to point OUTSIDE the project folder.
    const registryFile = path.join(tempRegistry, `${SPACE_ID}.json`)
    const registry = JSON.parse(await readFile(registryFile, 'utf8')) as Parameters<typeof JSON.parse>[0] extends never ? never : { projects: Record<string, { files: Record<string, { path: string; version: number }> }> }
    registry.projects[PROJECT_ID].files['asset-1'].path = path.join(tempRoot, '..', 'escaped.txt')
    await writeFile(registryFile, JSON.stringify(registry), 'utf8')
    stubBytes('v2')
    await expect(fetchSaved(baseInput({ version: 2 }))).rejects.toThrow('escaped the project folder')
    // Nothing was written outside.
    await expect(stat(path.join(tempRoot, 'escaped.txt'))).rejects.toThrow()
    await expect(stat(path.resolve(tempRoot, '..', 'escaped.txt'))).rejects.toThrow()
    // The poisoned record was dropped so a later fetch reassigns cleanly.
    const cleaned = JSON.parse(await readFile(registryFile, 'utf8')) as { projects: Record<string, { files: Record<string, unknown> }> }
    expect(cleaned.projects[PROJECT_ID]?.files['asset-1']).toBeUndefined()
    void first
  })

  it('a checksum-bearing version verifies while streaming; a mismatch publishes nothing', async () => {
    const bytes = 'CHECKSUMMED BYTES'
    const good = createHash('sha256').update(bytes, 'utf8').digest('hex')
    stubBytes(bytes)
    const ok = await fetchSaved(baseInput({ assetId: 'asset-ok', fileName: 'ok.txt', checksumSha256: good }))
    expect(await readFile(ok.path, 'utf8')).toBe(bytes)

    const bad = createHash('sha256').update('other bytes', 'utf8').digest('hex')
    stubBytes(bytes)
    await expect(fetchSaved(baseInput({ assetId: 'asset-bad', fileName: 'bad.txt', checksumSha256: bad }))).rejects.toThrow('checksum')
    // No visible file, no .part debris, no registry record for the failed asset.
    await expect(stat(path.join(tempRoot, SPACE_NAME, PROJECT_NAME, 'bad.txt'))).rejects.toThrow()
    const registry = JSON.parse(await registryRaw()) as { projects: Record<string, { files: Record<string, unknown> }> }
    expect(registry.projects[PROJECT_ID]?.files['asset-bad']).toBeUndefined()
    const siblings = await mkdirStatSiblings(path.join(tempRoot, SPACE_NAME, PROJECT_NAME, 'ok.txt'))
    expect(siblings.every(name => !name.startsWith('.bad.txt') || !name.endsWith('.part'))).toBe(true)
  })

  it('same-name PROJECTS get distinct folders via the project-id suffix, assignments fixed', async () => {
    const secondProjectId = 'project-2'
    const first = await fetchSaved(baseInput({ projectId: PROJECT_ID }))
    stubBytes('p2')
    const second = await fetchSaved(baseInput({ projectId: secondProjectId }))
    const firstProjectFolder = path.dirname(first.path)
    const secondProjectFolder = path.dirname(second.path)
    const root = await realRoot()
    expect(firstProjectFolder).toBe(path.join(root, SPACE_NAME, PROJECT_NAME))
    expect(secondProjectFolder).toBe(path.join(root, SPACE_NAME, `${PROJECT_NAME} (${secondProjectId.slice(-8)})`))
    // Fixed once: refetch keeps its folder.
    stubBytes('p2 again')
    const again = await fetchSaved(baseInput({ projectId: secondProjectId, version: 2 }))
    expect(path.dirname(again.path)).toBe(secondProjectFolder)
  })

  it('same-name SPACES across registries get distinct folders (no cross-enterprise overwrite)', async () => {
    // Space A fetches first and claims the plain display name…
    stubBytes('space A bytes')
    const first = await fetchSaved(baseInput({ productSpaceId: 'space-aaa1', projectId: 'p-a', spaceName: '团队空间' }))
    expect(path.dirname(path.dirname(first.path))).toBe(path.join(await realRoot(), '团队空间'))
    // …space B shows the SAME display name from its own registry and must
    // land in its own suffixed folder, never overwrite A's file.
    stubBytes('space B bytes')
    const second = await fetchSaved(baseInput({ productSpaceId: 'space-bbb2', projectId: 'p-b', spaceName: '团队空间' }))
    expect(path.dirname(path.dirname(second.path))).toBe(path.join(await realRoot(), `团队空间 (space-bb)`))
    expect(second.path.startsWith(path.dirname(first.path))).toBe(false)
    expect(await readFile(first.path, 'utf8')).toBe('space A bytes')
    // The assignments are FIXED per registry: refetching either space keeps
    // its own folder.
    stubBytes('space A bytes v2')
    const firstAgain = await fetchSaved(baseInput({ productSpaceId: 'space-aaa1', projectId: 'p-a', spaceName: '团队空间', version: 2 }))
    expect(path.dirname(firstAgain.path)).toBe(path.dirname(first.path))
    stubBytes('space B bytes v2')
    const secondAgain = await fetchSaved(baseInput({ productSpaceId: 'space-bbb2', projectId: 'p-b', spaceName: '团队空间', version: 2 }))
    expect(path.dirname(secondAgain.path)).toBe(path.dirname(second.path))
  })

  it('space-name collisions fold case so mac/win case-insensitive disks stay safe', async () => {
    stubBytes('upper bytes')
    const upper = await fetchSaved(baseInput({ productSpaceId: 'space-up1', projectId: 'p-u', spaceName: 'Team Files' }))
    expect(path.dirname(path.dirname(upper.path))).toBe(path.join(await realRoot(), 'Team Files'))
    stubBytes('lower bytes')
    const lower = await fetchSaved(baseInput({ productSpaceId: 'space-lo2', projectId: 'p-l', spaceName: 'team files' }))
    expect(path.dirname(path.dirname(lower.path))).toBe(path.join(await realRoot(), 'team files (space-lo)'))
    expect(await readFile(upper.path, 'utf8')).toBe('upper bytes')
  })

  it('an unregistered asset does NOT clobber a file the user placed at the same name', async () => {
    // The user hand-places a file at the exact candidate path BEFORE the
    // asset is ever fetched (no registry record exists).
    const projectDir = path.join(await realRoot(), SPACE_NAME, PROJECT_NAME)
    await mkdir(projectDir, { recursive: true })
    const userPath = path.join(projectDir, '手放.md')
    await writeFile(userPath, 'USER FILE', 'utf8')
    stubBytes('FETCHED BYTES')
    const result = await fetchSaved(baseInput({ assetId: 'asset-user1', fileName: '手放.md' }))
    expect(result.reused).toBe(false)
    expect(path.basename(result.path)).toBe('手放 (asset-us).md')
    // The hand-placed file is untouched; the fetch landed beside it.
    expect(await readFile(userPath, 'utf8')).toBe('USER FILE')
    expect(await readFile(result.path, 'utf8')).toBe('FETCHED BYTES')
    // The assignment is fixed: refetching the same asset reuses its path.
    const again = await fetchSaved(baseInput({ assetId: 'asset-user1', fileName: '手放.md' }))
    expect(again.reused).toBe(true)
    expect(again.path).toBe(result.path)
  })

  it('concurrent fetches of ONE space serialize: both registry records survive', async () => {
    // Injection seam for download timing: asset-a stalls inside its download
    // grant until released, so without the mutex asset-b would read the
    // still-empty registry and the last registry write would drop a record.
    let releaseA: () => void = () => {}
    const gateA = new Promise<void>(resolve => { releaseA = resolve })
    const first = fetchSaved(baseInput({
      assetId: 'asset-a1',
      fileName: '并发.txt',
      fetchDownload: async () => {
        await gateA
        return { url: 'grant-a' }
      },
    }))
    const second = fetchSaved(baseInput({ assetId: 'asset-b2', fileName: '并发.txt' }))
    // Give the racing read a fair chance to happen if the mutex were missing.
    await new Promise(resolve => setTimeout(resolve, 50))
    releaseA()
    const [resultA, resultB] = await Promise.all([first, second])
    expect(resultA.path).not.toBe(resultB.path)
    const registry = JSON.parse(await registryRaw()) as { projects: Record<string, { files: Record<string, { path: string }> }> }
    expect(registry.projects[PROJECT_ID]?.files['asset-a1']).toBeTruthy()
    expect(registry.projects[PROJECT_ID]?.files['asset-b2']).toBeTruthy()
    // Both files exist at their assigned paths.
    expect(await readFile(resultA.path, 'utf8')).toBe('BYTES v1')
    expect(await readFile(resultB.path, 'utf8')).toBe('BYTES v1')
  }, 20000)

  it('a registry whose project folder resolves OUTSIDE the root fails closed and is wiped', async () => {
    await mkdir(tempRegistry, { recursive: true })
    await writeFile(
      path.join(tempRegistry, `${SPACE_ID}.json`),
      JSON.stringify({
        spaceFolder: SPACE_NAME,
        projects: { [PROJECT_ID]: { folder: path.join('..', '..', 'escaped-outside'), files: {} } },
      }),
      'utf8',
    )
    stubBytes('never lands')
    await expect(fetchSaved(baseInput())).rejects.toThrow('escaped the local project files root')
    // Nothing was created outside the root.
    await expect(stat(path.resolve(tempRoot, '..', '..', 'escaped-outside'))).rejects.toThrow()
    // The poisoned project record was wiped so a later fetch reassigns.
    const cleaned = JSON.parse(await readFile(path.join(tempRegistry, `${SPACE_ID}.json`), 'utf8')) as { projects: Record<string, unknown> }
    expect(cleaned.projects[PROJECT_ID]).toBeUndefined()
  })
})

describe('first-assignment notification (POO-375 D2)', () => {
  /** Records (productSpaceId, projectId) pairs the notifier receives. */
  function captureNotifications(): Array<{ space: string; project: string }> {
    const received: Array<{ space: string; project: string }> = []
    setProjectFolderAssignedNotifier((space, project) => {
      received.push({ space, project })
    })
    return received
  }

  it('the FIRST fetch notifies once and the registry then resolves the project local dir', async () => {
    const received = captureNotifications()
    const before = await resolveSessionProjectLocalDir(SPACE_ID, PROJECT_ID)
    expect(before).toBeNull()
    await fetchSaved(baseInput())
    expect(received).toEqual([{ space: SPACE_ID, project: PROJECT_ID }])
    // This is exactly the value the SessionManager backfills into running agents.
    const dir = await resolveSessionProjectLocalDir(SPACE_ID, PROJECT_ID)
    expect(dir).toBe(path.join(await realRoot(), SPACE_NAME, PROJECT_NAME))
  })

  it('later fetches of the SAME pair (reuse, newer version) do not notify again', async () => {
    const received = captureNotifications()
    await fetchSaved(baseInput())
    expect(received.length).toBe(1)
    stubBytes('SHOULD NEVER LAND')
    await fetchSaved(baseInput()) // same version → reuse
    expect(received.length).toBe(1)
    stubBytes('BYTES v2')
    await fetchSaved(baseInput({ version: 2 })) // newer version → overwrite
    expect(received.length).toBe(1)
  })

  it('a DIFFERENT project of the same space notifies with its own pair', async () => {
    const received = captureNotifications()
    await fetchSaved(baseInput())
    stubBytes('p2')
    await fetchSaved(baseInput({ projectId: 'project-2', projectName: '第二个项目' }))
    expect(received).toEqual([
      { space: SPACE_ID, project: PROJECT_ID },
      { space: SPACE_ID, project: 'project-2' },
    ])
  })

  it('a needs-confirm oversized grant writes NO registry and notifies nobody', async () => {
    const received = captureNotifications()
    const result = await fetchProjectFileToLocal(baseInput({
      fetchDownload: async () => ({ url: 'grant-url', sizeBytes: 50_000_001 }),
    }))
    expect(result.status).toBe('needs-confirm')
    await expect(readFile(path.join(tempRegistry, `${SPACE_ID}.json`), 'utf8')).rejects.toThrow()
    expect(received).toEqual([])
  })

  // ---- POO-375 (P3 review): notification ordering under poison ----

  it('the fetch AWAITS the notifier: the backfill is never in flight when the fetch returns', async () => {
    const events: Array<{ space: string; project: string }> = []
    setProjectFolderAssignedNotifier(async (space, project) => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      events.push({ space, project })
    })
    await fetchSaved(baseInput())
    // No sleep: if the notifier's promise were not awaited, this would run
    // before the deferred push and fail.
    expect(events).toEqual([{ space: SPACE_ID, project: PROJECT_ID }])
  })

  it('a poisoned FILE record still notifies when the folder assignment itself persisted (first-timer)', async () => {
    const received = captureNotifications()
    // Seed a registry whose SPACE folder is not yet assigned (first-timer)
    // but whose project record already carries a poisoned FILE path.
    await mkdir(tempRegistry, { recursive: true })
    await writeFile(
      path.join(tempRegistry, `${SPACE_ID}.json`),
      JSON.stringify({
        spaceFolder: '',
        projects: { [PROJECT_ID]: { folder: PROJECT_NAME, files: { 'asset-1': { path: path.join(await realRoot(), '..', 'escaped.txt'), version: 1, fetchedAt: '' } } } },
      }),
      'utf8',
    )
    stubBytes('never lands')
    await expect(fetchSaved(baseInput())).rejects.toThrow('escaped the project folder')
    // The FILE record was dropped fail-closed, but the SAME registry write
    // persisted the space/project folder assignment — running agents of the
    // pair must still be backfilled. (Deleting the notify here makes this
    // test red.)
    expect(received).toEqual([{ space: SPACE_ID, project: PROJECT_ID }])
  })

  it('a poisoned PROJECT folder wipes the record and notifies NOBODY', async () => {
    const received = captureNotifications()
    await mkdir(tempRegistry, { recursive: true })
    await writeFile(
      path.join(tempRegistry, `${SPACE_ID}.json`),
      JSON.stringify({
        spaceFolder: SPACE_NAME,
        projects: { [PROJECT_ID]: { folder: path.join('..', '..', 'escaped-outside'), files: {} } },
      }),
      'utf8',
    )
    stubBytes('never lands')
    await expect(fetchSaved(baseInput())).rejects.toThrow('escaped the local project files root')
    // The project record was fail-closed cleared: the pair has NO persisted
    // folder assignment, so there is nothing to backfill. (Adding a notify to
    // that branch makes this test red.)
    expect(received).toEqual([])
  })
})

describe('lookupProjectFileLocal (POO-304 P3 review)', () => {
  /** Seeds a registry file with ONE record and (optionally) its file. */
  async function seedRegistry(record: unknown, withFile: boolean): Promise<void> {
    await mkdir(tempRegistry, { recursive: true })
    await writeFile(
      path.join(tempRegistry, `${SPACE_ID}.json`),
      JSON.stringify({
        spaceFolder: SPACE_NAME,
        projects: { [PROJECT_ID]: { folder: PROJECT_NAME, files: { 'asset-1': record } } },
      }),
      'utf8',
    )
    if (withFile) {
      await mkdir(path.join(await realRoot(), SPACE_NAME, PROJECT_NAME), { recursive: true })
      await writeFile(path.join(await realRoot(), SPACE_NAME, PROJECT_NAME, '需求说明.md'), 'BYTES v1', 'utf8')
    }
  }

  it('answers the registered copy (realpath spelling) for a present file', async () => {
    const real = await realRoot()
    const registered = path.join(real, SPACE_NAME, PROJECT_NAME, '需求说明.md')
    await seedRegistry({ path: registered, version: 2, fetchedAt: '' }, true)
    const local = await lookupProjectFileLocal(SPACE_ID, PROJECT_ID, 'asset-1')
    // POO-385 review F7: the answer now carries name/layer — a PRE-F7
    // record (neither field) degrades to the on-disk basename / 'material'.
    expect(local).toEqual({ path: registered, version: 2, name: '需求说明.md', layer: 'material' })
  })

  it('a record WITH name and layer=fact answers both fields verbatim (review F7)', async () => {
    const real = await realRoot()
    const registered = path.join(real, SPACE_NAME, PROJECT_NAME, '需求说明.md')
    await seedRegistry({ path: registered, version: 2, fetchedAt: '', name: '需求说明（新）.md', layer: 'fact' }, true)
    const local = await lookupProjectFileLocal(SPACE_ID, PROJECT_ID, 'asset-1')
    expect(local).toEqual({ path: registered, version: 2, name: '需求说明（新）.md', layer: 'fact' })
  })

  it('a record whose path escapes the root is REJECTED (same containment caliber as the fetch flow)', async () => {
    const outside = path.resolve(await realRoot(), '..', 'outside-copy.md')
    await mkdir(path.dirname(outside), { recursive: true })
    const { writeFile: writeOut } = await import('node:fs/promises')
    await writeOut(outside, 'planted', 'utf8')
    try {
      await seedRegistry({ path: outside, version: 2, fetchedAt: '' }, false)
      expect(await lookupProjectFileLocal(SPACE_ID, PROJECT_ID, 'asset-1')).toBeNull()
    } finally {
      const { rm } = await import('node:fs/promises')
      await rm(outside, { force: true })
    }
  })

  it('a planted SYMLINK pointing outside the root is rejected (realpath hides nothing)', async () => {
    const real = await realRoot()
    const inside = path.join(real, SPACE_NAME, PROJECT_NAME, '需求说明.md')
    await seedRegistry({ path: inside, version: 1, fetchedAt: '' }, true)
    // Replace the real file with a symlink at the SAME registered path that
    // points OUTSIDE the root — the realpath judgment must refuse it.
    const outside = path.resolve(real, '..', 'outside-symlink-target.md')
    const { writeFile: writeOut, symlink, unlink: unlinkFile } = await import('node:fs/promises')
    await writeOut(outside, 'planted', 'utf8')
    await unlinkFile(inside)
    await symlink(outside, inside)
    try {
      expect(await lookupProjectFileLocal(SPACE_ID, PROJECT_ID, 'asset-1')).toBeNull()
    } finally {
      await unlinkFile(inside)
      const { rm } = await import('node:fs/promises')
      await rm(outside, { force: true })
    }
  })

  it('a vanished file answers null and creates NOTHING (no mkdir ahead of a read)', async () => {
    const real = await realRoot()
    const registered = path.join(real, SPACE_NAME, '丢失', '需求说明.md')
    await seedRegistry({ path: registered, version: 1, fetchedAt: '' }, false)
    expect(await lookupProjectFileLocal(SPACE_ID, PROJECT_ID, 'asset-1')).toBeNull()
    // The lookup is read-only: the missing file's directory must not appear.
    const exists = await stat(path.join(real, SPACE_NAME, '丢失')).then(() => true).catch(() => false)
    expect(exists).toBe(false)
  })
})

/** Directory listing of the folder containing `filePath` (creation-tolerant). */
async function mkdirStatSiblings(filePath: string): Promise<string[]> {
  const { readdir } = await import('node:fs/promises')
  try {
    return await readdir(path.dirname(filePath))
  } catch {
    return []
  }
}

/* ------------------------------------------------------------------ */
/* POO-385 — registerProjectFileLocalCopy (登记即复制)                  */
/* ------------------------------------------------------------------ */

describe('registerProjectFileLocalCopy (POO-385)', () => {
  /** A "just uploaded" source file OUTSIDE the project folder — the shape
   * pcUploadFile holds after a successful upload (an arbitrary local path). */
  let sourceDir = ''

  function registerInput(overrides: Partial<Parameters<typeof registerProjectFileLocalCopy>[0]> = {}): Parameters<typeof registerProjectFileLocalCopy>[0] {
    return {
      productSpaceId: SPACE_ID,
      projectId: PROJECT_ID,
      spaceName: SPACE_NAME,
      projectName: PROJECT_NAME,
      assetId: 'asset-up-1',
      version: 1,
      fileName: '已上传文件.txt',
      sourcePath: path.join(sourceDir, '已上传文件.txt'),
      // The default digest matches the bytes beforeEach wrote; a test that
      // rewrites the source passes its own matching (or deliberately wrong)
      // checksum through overrides.
      checksumSha256: createHash('sha256').update('UPLOADED BYTES', 'utf8').digest('hex'),
      ...overrides,
    }
  }

  beforeEach(async () => {
    sourceDir = await mkdtemp(path.join(tmpdir(), 'pc-local-source-'))
    await writeFile(path.join(sourceDir, '已上传文件.txt'), 'UPLOADED BYTES', 'utf8')
  })

  afterEach(() => {
    if (sourceDir) void rm(sourceDir, { recursive: true, force: true })
  })

  it('registers the uploaded file under <root>/<空间>/<项目>/ and a SAME-VERSION re-register reuses it', async () => {
    const result = await registerProjectFileLocalCopy(registerInput())
    expect(result.status).toBe('registered')
    if (result.status !== 'registered') return
    expect(result.reused).toBe(false)
    expect(result.path.startsWith(await realRoot())).toBe(true)
    expect(result.path.includes(SPACE_NAME)).toBe(true)
    expect(result.path.includes(PROJECT_NAME)).toBe(true)
    expect(path.basename(result.path)).toBe('已上传文件.txt')
    expect(await readFile(result.path, 'utf8')).toBe('UPLOADED BYTES')
    // The registry record IS the fetch flow's record: the same version
    // re-registers as reused without rewriting the bytes.
    const again = await registerProjectFileLocalCopy(registerInput())
    expect(again.status).toBe('registered')
    if (again.status === 'registered') {
      expect(again.reused).toBe(true)
      expect(again.path).toBe(result.path)
    }
    const registry = JSON.parse(await registryRaw()) as { projects: Record<string, { files: Record<string, { version: number; path: string }> }> }
    expect(registry.projects[PROJECT_ID]?.files['asset-up-1']?.version).toBe(1)
    expect(registry.projects[PROJECT_ID]?.files['asset-up-1']?.path).toBe(result.path)
  })

  it('a NEWER version overwrites the SAME fixed path (fetch parity)', async () => {
    const first = await registerProjectFileLocalCopy(registerInput())
    if (first.status !== 'registered') throw new Error('expected registered')
    await writeFile(path.join(sourceDir, '已上传文件.txt'), 'UPLOADED v2', 'utf8')
    const good = createHash('sha256').update('UPLOADED v2', 'utf8').digest('hex')
    const second = await registerProjectFileLocalCopy(registerInput({ version: 2, checksumSha256: good }))
    expect(second.status).toBe('registered')
    if (second.status === 'registered') {
      expect(second.reused).toBe(false)
      expect(second.path).toBe(first.path)
    }
    expect(await readFile(first.path, 'utf8')).toBe('UPLOADED v2')
    const registry = JSON.parse(await registryRaw()) as { projects: Record<string, { files: Record<string, { version: number }> }> }
    expect(registry.projects[PROJECT_ID]?.files['asset-up-1']?.version).toBe(2)
  })

  it('a SYMLINK source is refused (not_a_regular_file) and registers nothing', async () => {
    const real = await realRoot()
    const target = path.join(await mkdtemp(path.join(tmpdir(), 'pc-local-target-')), 'target.txt')
    await writeFile(target, 'elsewhere', 'utf8')
    // A symlink TO a regular file — lstat still refuses it: the registered
    // copy must be real bytes, never an alias that can be repointed later.
    const linkPath = path.join(sourceDir, '符号链接.txt')
    const { symlink } = await import('node:fs/promises')
    await symlink(target, linkPath)
    try {
      const result = await registerProjectFileLocalCopy(registerInput({ sourcePath: linkPath }))
      expect(result).toEqual({ status: 'skipped', reason: 'not_a_regular_file' })
      // No registry file, no project folder — nothing was created.
      await expect(stat(path.join(real, SPACE_NAME))).rejects.toThrow()
      await expect(readFile(path.join(tempRegistry, `${SPACE_ID}.json`), 'utf8')).rejects.toThrow()
    } finally {
      await rm(path.dirname(target), { recursive: true, force: true })
    }
  })

  it('a checksum mismatch discards the temp file and registers nothing', async () => {
    const wrong = createHash('sha256').update('other bytes', 'utf8').digest('hex')
    const result = await registerProjectFileLocalCopy(registerInput({ checksumSha256: wrong }))
    expect(result).toEqual({ status: 'skipped', reason: 'checksum_mismatch' })
    await expect(stat(path.join(await realRoot(), SPACE_NAME, PROJECT_NAME, '已上传文件.txt'))).rejects.toThrow()
    const registry = JSON.parse(await registryRaw().catch(() => '{}') as string) as { projects?: Record<string, unknown> }
    expect(registry.projects?.[PROJECT_ID]).toBeUndefined()
  })

  it('an unreadable source answers source_unreadable (missing file, relative path)', async () => {
    expect(await registerProjectFileLocalCopy(registerInput({ sourcePath: path.join(sourceDir, 'gone.txt') })))
      .toEqual({ status: 'skipped', reason: 'source_unreadable' })
    expect(await registerProjectFileLocalCopy(registerInput({ sourcePath: 'relative/path.txt' })))
      .toEqual({ status: 'skipped', reason: 'source_unreadable' })
  })

  it('no trusted project name + unassigned folder skips (no_trusted_project_name 防呆)', async () => {
    // FRESH space id so no other test's registry assigns the folder first.
    const freshSpace = `space-fresh-${Date.now()}`
    const result = await registerProjectFileLocalCopy(registerInput({
      productSpaceId: freshSpace,
      projectName: '',
    }))
    expect(result).toEqual({ status: 'skipped', reason: 'no_trusted_project_name' })
    // The fallback id-name folder must NEVER be pinned by the register flow.
    const registry = await readFile(path.join(tempRegistry, `${freshSpace}.json`), 'utf8').catch(() => '')
    expect(registry).toBe('')
    await expect(stat(path.join(await realRoot(), `project-${freshSpace.slice(-8)}`))).rejects.toThrow()
  })

  it('no trusted name still registers when the folder is ALREADY assigned', async () => {
    const first = await registerProjectFileLocalCopy(registerInput())
    if (first.status !== 'registered') throw new Error('expected registered')
    // Name lost (no session carries one), but the folder assignment exists —
    // the fixed assignment wins over the missing name.
    const again = await registerProjectFileLocalCopy(registerInput({
      assetId: 'asset-up-2',
      fileName: '第二个.txt',
      projectName: '',
    }))
    expect(again.status).toBe('registered')
    if (again.status === 'registered') {
      expect(path.dirname(again.path)).toBe(path.dirname(first.path))
    }
  })

  it('same_file with a MATCHING checksum advances the registry version (review F8)', async () => {
    const first = await registerProjectFileLocalCopy(registerInput())
    if (first.status !== 'registered') throw new Error('expected registered')
    // The user fetched the copy, edited it, re-uploaded it as a NEW version —
    // the source now lives AT the registered path. The disk content IS the
    // new version: the record's version moves to 2 so a later local-first
    // read answers the new version honestly, without recopying the bytes.
    await writeFile(first.path, 'USER EDIT AS NEW VERSION', 'utf8')
    const good = createHash('sha256').update('USER EDIT AS NEW VERSION', 'utf8').digest('hex')
    const again = await registerProjectFileLocalCopy(registerInput({ version: 2, checksumSha256: good, sourcePath: first.path }))
    expect(again).toEqual({ status: 'skipped', reason: 'same_file' })
    // The Agent's edit target keeps its bytes (the copy was NOT clobbered
    // with a fresh inode for identical placement)…
    expect(await readFile(first.path, 'utf8')).toBe('USER EDIT AS NEW VERSION')
    // …and the registry record now names the NEW version.
    const registry = JSON.parse(await registryRaw()) as { projects: Record<string, { files: Record<string, { version: number }> }> }
    expect(registry.projects[PROJECT_ID]?.files['asset-up-1']?.version).toBe(2)
  })

  it('same_file with a MISMATCHED checksum keeps the old record version (review F8)', async () => {
    const first = await registerProjectFileLocalCopy(registerInput())
    if (first.status !== 'registered') throw new Error('expected registered')
    // The file changed UNDER the upload (the digest no longer matches the
    // disk bytes) — no version advance is fabricated; the record stays.
    await writeFile(first.path, 'USER EDIT AS NEW VERSION', 'utf8')
    const stale = createHash('sha256').update('SOMETHING ELSE', 'utf8').digest('hex')
    const again = await registerProjectFileLocalCopy(registerInput({ version: 2, checksumSha256: stale, sourcePath: first.path }))
    expect(again).toEqual({ status: 'skipped', reason: 'same_file' })
    expect(await readFile(first.path, 'utf8')).toBe('USER EDIT AS NEW VERSION')
    const registry = JSON.parse(await registryRaw()) as { projects: Record<string, { files: Record<string, { version: number }> }> }
    expect(registry.projects[PROJECT_ID]?.files['asset-up-1']?.version).toBe(1)
  })

  it('concurrent fetch + register of ONE space keep BOTH registry records', async () => {
    // Same discipline as the fetch-vs-fetch mutex test: the fetch stalls in
    // its grant until released, so without the shared per-space lock the
    // register would read the still-empty registry and a racing registry
    // write would drop one record.
    let releaseFetch: () => void = () => {}
    const gate = new Promise<void>(resolve => { releaseFetch = resolve })
    stubBytes('FETCHED BYTES')
    const fetching = fetchSaved(baseInput({
      assetId: 'asset-fx-1',
      fileName: '并发.txt',
      fetchDownload: async () => {
        await gate
        return { url: 'grant-x' }
      },
    }))
    const registering = registerProjectFileLocalCopy(registerInput({ assetId: 'asset-up-9', fileName: '登记.txt' }))
    await new Promise(resolve => setTimeout(resolve, 50))
    releaseFetch()
    const [fetched, registered] = await Promise.all([fetching, registering])
    expect(fetched.path).toBeTruthy()
    expect(registered.status).toBe('registered')
    const registry = JSON.parse(await registryRaw()) as { projects: Record<string, { files: Record<string, { path: string }> }> }
    expect(registry.projects[PROJECT_ID]?.files['asset-fx-1']).toBeTruthy()
    expect(registry.projects[PROJECT_ID]?.files['asset-up-9']).toBeTruthy()
    // Both files exist at their assigned paths.
    expect(await readFile(fetched.path, 'utf8')).toBe('FETCHED BYTES')
    if (registered.status === 'registered') {
      expect(await readFile(registered.path, 'utf8')).toBe('UPLOADED BYTES')
    }
  }, 20000)

  it('registration assigns the folders: resolveSessionProjectLocalDir answers non-null', async () => {
    const before = await resolveSessionProjectLocalDir(SPACE_ID, PROJECT_ID)
    expect(before).toBeNull()
    const registered = await registerProjectFileLocalCopy(registerInput())
    expect(registered.status).toBe('registered')
    const dir = await resolveSessionProjectLocalDir(SPACE_ID, PROJECT_ID)
    expect(dir).toBe(path.join(await realRoot(), SPACE_NAME, PROJECT_NAME))
  })

  it('the FIRST register notifies the folder-assignment listener (fetch parity)', async () => {
    const received: Array<{ space: string; project: string }> = []
    setProjectFolderAssignedNotifier((space, project) => {
      received.push({ space, project })
    })
    await registerProjectFileLocalCopy(registerInput())
    expect(received).toEqual([{ space: SPACE_ID, project: PROJECT_ID }])
  })
})
