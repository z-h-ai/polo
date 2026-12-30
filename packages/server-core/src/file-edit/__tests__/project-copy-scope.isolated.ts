/**
 * POO-450 review fixes — the write-scope's project-copy wiring and the
 * classifier's fail-open inheritance:
 *
 * - review P0: `projectLocalDir` is OWN TERRITORY — project files' local
 *   copies outside it fall to the generic classifier (personal folder →
 *   external: a grant gate; another project root → blocked). Covers the
 *   tool-shape ctx (resolveSessionProjectLocalDir), the IPC reverse lookup
 *   (findProjectLocalDirByLocalPath through the real handler registration),
 *   the OTHER-project copy refusal, and the config-internal refusal.
 * - review P1-1: the write side must NOT inherit the read-side classifier's
 *   fail-open — an internal classifier error BLOCKS (never allows).
 *
 * Isolated: mutates POLO_AI_CONFIG_DIR + the local-files test seams. The
 * fake project root sits under ~/Documents (a personal_folder for the
 * classifier) so the non-territory refusals are observable without
 * touching the real `~/Polo/项目文件` root; it is removed in afterAll.
 *
 * Run: bun test ./packages/server-core/src/file-edit/__tests__/project-copy-scope.isolated.ts
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, rmdirSync } from 'fs'
import { tmpdir, homedir } from 'os'
import { join } from 'path'

const configDir = mkdtempSync(join(tmpdir(), 'polo450-projcopy-'))
process.env.POLO_AI_CONFIG_DIR = configDir

// Under ~/Documents so the classifier's personal-folder rules apply — the
// projectLocalDir territory must WIN over that classification.
// POO-628（run cnb-76e）：runner 容器的 home 下 Documents 目录不存在——mkdtemp
// 不建父链直接 ENOENT；先递归建父目录（夹具语义＝~/Documents 下的个人夹，保持
// 不变）。审查 P2-6：记录创建前的存在性——若 ~/Documents 是本测试建出来的，
// afterAll 里非递归 rmdir 还原（仅在空时成功，不吞别人家目录里的内容）。
const documentsDir = join(homedir(), 'Documents')
const documentsExistedBefore = existsSync(documentsDir)
mkdirSync(documentsDir, { recursive: true })
const ROOT = mkdtempSync(join(documentsDir, '.polo450-projcopy-root-'))
const REGISTRY_DIR = mkdtempSync(join(tmpdir(), 'polo450-projcopy-reg-'))

const {
  setProjectContextLocalRootForTests,
  setProjectContextRegistryDirForTests,
  resolveSessionProjectLocalDir,
  findProjectLocalDirByLocalPath,
} = await import('../../project-context/local-files')
const { resolveWriteScope } = await import('../write-scope')
const { classifySinglePath } = await import('@polo-ai/shared/agent/core/local-access-scope')
const { registerFileEditHandlers } = await import('../../handlers/rpc/file-edit')
const { RPC_CHANNELS } = await import('@polo-ai/shared/protocol')
const { describe: bunDescribe, it, expect, beforeAll, afterAll } = await import('bun:test')
import type { HandlerDeps } from '../../handlers/handler-deps'
import type { RpcServer } from '../../transport/types'

const SPACE = '团队空间'
const PROJECT_A_DIR = join(ROOT, SPACE, '项目一')
const PROJECT_B_DIR = join(ROOT, SPACE, '项目二')
const FILE_A = join(PROJECT_A_DIR, 'report.md')
const FILE_B = join(PROJECT_B_DIR, 'other.md')
const SESSION_DIR = join(configDir, 'sessions', 's1')

const deps = { platform: { logger: { warn: () => {}, error: () => {} } } } as unknown as HandlerDeps
const handlers = new Map<string, (ctx: { workspaceId: string | null }, input: unknown) => Promise<unknown>>()

bunDescribe('project local copy write scope (POO-450 review P0)', () => {
  beforeAll(() => {
    setProjectContextLocalRootForTests(ROOT)
    setProjectContextRegistryDirForTests(REGISTRY_DIR)
    mkdirSync(PROJECT_A_DIR, { recursive: true })
    mkdirSync(PROJECT_B_DIR, { recursive: true })
    mkdirSync(SESSION_DIR, { recursive: true })
    writeFileSync(FILE_A, '# 项目报告\n', 'utf-8')
    writeFileSync(FILE_B, '另一个项目的文件\n', 'utf-8')
    // A space registry shaped exactly like the fetch flow writes it.
    writeFileSync(join(REGISTRY_DIR, 'sp-1.json'), JSON.stringify({
      spaceFolder: SPACE,
      projects: {
        'pj-1': {
          folder: '项目一',
          files: { 'asset-1': { path: FILE_A, version: 3, fetchedAt: new Date().toISOString(), name: 'report.md', layer: 'material' } },
        },
        'pj-2': {
          folder: '项目二',
          files: { 'asset-2': { path: FILE_B, version: 1, fetchedAt: new Date().toISOString(), name: 'other.md', layer: 'material' } },
        },
      },
    }), 'utf-8')

    registerFileEditHandlers({
      handle: (channel: string, fn: (ctx: { workspaceId: string | null }, input: unknown) => Promise<unknown>) => {
        handlers.set(channel, fn)
      },
    } as unknown as RpcServer, deps)
  })

  afterAll(() => {
    setProjectContextLocalRootForTests(null)
    setProjectContextRegistryDirForTests(null)
    rmSync(ROOT, { recursive: true, force: true })
    // ~/Documents 仅当是本测试建出来时才拆（非递归：空目录才成功）。
    if (!documentsExistedBefore) {
      try {
        rmdirSync(documentsDir)
      } catch {
        /* 目录非空——还有别的内容在，不动它 */
      }
    }
  })

  it('the session-bound resolver hands the project dir to the scope (tool-shape ctx)', async () => {
    const projectLocalDir = (await resolveSessionProjectLocalDir('sp-1', 'pj-1')) ?? undefined
    expect(projectLocalDir).toBe(PROJECT_A_DIR)
    const scope = resolveWriteScope(FILE_A, { sessionDir: SESSION_DIR, projectLocalDir })
    expect(scope).toEqual({ scope: 'own' })
    // A project copy is writable through the pipeline ctx with it wired.
    const { writeTextFile, describeFile } = await import('../write-pipeline')
    const described = await describeFile(FILE_A, { sessionDir: SESSION_DIR, projectLocalDir, workspaceId: 'w1' })
    expect(described.writeScope).toBe('own')
    const written = await writeTextFile({ path: FILE_A, content: '# 项目报告\n改过了\n', reason: 'ai-edit', origin: { kind: 'assistant', toolUseId: 't1' } }, { sessionDir: SESSION_DIR, projectLocalDir, workspaceId: 'w1' })
    expect(written.status).toBe('written')
    expect(readFileSync(FILE_A, 'utf-8')).toBe('# 项目报告\n改过了\n')
  })

  it('WITHOUT the project dir the same path falls to the classifier (a personal folder → external)', () => {
    // The P0 symptom: the territory input is the ONLY thing that makes the
    // project copy own — without it the generic classifier answers
    // external (grant-gated), which is what every un-wired ctx produced.
    const scope = resolveWriteScope(FILE_A, { sessionDir: SESSION_DIR })
    expect(scope).toEqual({ scope: 'external' })
  })

  it('the IPC path reverse-looks-up the project dir from the registry and WRITES', async () => {
    const handler = handlers.get(RPC_CHANNELS.file.WRITE_TEXT)
    expect(handler).toBeDefined()
    // A handler-shaped ctx: workspace only — no session, no project identity.
    const response = await handler?.({ workspaceId: 'ws-9' }, {
      path: FILE_A,
      content: '# IPC 写入\n',
      reason: 'self-save',
      origin: { kind: 'user' },
    })
    expect(response).toMatchObject({ status: 'written' })
    expect(readFileSync(FILE_A, 'utf-8')).toBe('# IPC 写入\n')
  })

  it('findProjectLocalDirByLocalPath answers the owning project dir (and null outside)', async () => {
    expect(await findProjectLocalDirByLocalPath(FILE_A)).toBe(PROJECT_A_DIR)
    expect(await findProjectLocalDirByLocalPath(FILE_B)).toBe(PROJECT_B_DIR)
    expect(await findProjectLocalDirByLocalPath(join(ROOT, SPACE, 'nope.md'))).toBe(null)
    expect(await findProjectLocalDirByLocalPath(SESSION_DIR)).toBe(null)
  })

  it('ANOTHER project copy stays refused (never inherits project A territory)', async () => {
    const projectLocalDir = (await resolveSessionProjectLocalDir('sp-1', 'pj-1')) ?? undefined
    // Project B is OUTSIDE project A's dir → the classifier's personal-
    // folder verdict → external → the pipeline refuses without a grant.
    const scope = resolveWriteScope(FILE_B, { sessionDir: SESSION_DIR, projectLocalDir })
    expect(scope).toEqual({ scope: 'external' })
    const { writeTextFile } = await import('../write-pipeline')
    const result = await writeTextFile({ path: FILE_B, content: '破坏\n', reason: 'ai-edit' }, { sessionDir: SESSION_DIR, projectLocalDir, workspaceId: 'w1' })
    expect(result.status).toBe('grant-required')
    expect(readFileSync(FILE_B, 'utf-8')).toBe('另一个项目的文件\n')
  })

  it('a ~/.polo-ai internal (non-session) file is still config-internal', async () => {
    const internal = join(configDir, 'remembered-grants.json')
    writeFileSync(internal, '{}')
    const scope = resolveWriteScope(internal, { sessionDir: SESSION_DIR, projectLocalDir: PROJECT_A_DIR })
    expect(scope).toEqual({ scope: 'blocked', reason: 'config-internal' })
  })
})

bunDescribe('write scope does not inherit the classifier fail-open (POO-450 review P1-1)', () => {
  /**
   * A designatedPaths store whose `has` throws INSIDE the classifier — a
   * field only the classifier consumes (write-scope itself never reads it),
   * so the throw surfaces from the classification, not from the territory
   * pre-check.
   */
  function hostileCtx(): Record<string, unknown> {
    return {
      designatedPaths: new Proxy({}, {
        get() {
          throw new Error('classifier boom')
        },
      }),
    }
  }

  it('classifySinglePathStrict surfaces the error; the read-side entry still fails open', () => {
    const p = join(ROOT, SPACE, '项目一', 'report.md')
    // Read side: fail-open allow (the read behavior is unchanged).
    expect(classifySinglePath(p, hostileCtx() as never).action).toBe('allow')
    // Write side: the strict entry throws → resolveWriteScope answers
    // blocked(classifier-error). The old code called the fail-open entry,
    // so its catch was a dead branch and the same ctx answered own.
    const scope = resolveWriteScope(p, hostileCtx() as never)
    expect(scope).toEqual({ scope: 'blocked', reason: 'classifier-error' })
  })

  it('a classifier-restricted verdict still blocks without any error', () => {
    // another_project (the REAL project-files root shape — judged, never
    // touched on disk) is confirm + not personal → blocked/restricted.
    const otherProject = join(homedir(), 'Polo', '项目文件', '某空间', '别的项目', 'x.md')
    const scope = resolveWriteScope(otherProject, { sessionDir: SESSION_DIR })
    expect(scope).toEqual({ scope: 'blocked', reason: 'classifier-restricted' })
  })
})

bunDescribe('tmpdir/home territory comparison resolves symlinks (POO-450 review 漏派)', () => {
  it('a file inside the OS tempdir is own through BOTH path shapes (/var vs /private/var)', async () => {
    const tempFile = join(tmpdir(), `.polo450-tmp-shape-${process.pid}-${Date.now()}.md`)
    writeFileSync(tempFile, 'temp\n', 'utf-8')
    try {
      // 未解析形态：与 RESOLVED tmpdir 根比较，曾经判出自己领地之外——平台
      // 无关的语义，两种平台都断言。
      expect(resolveWriteScope(tempFile, { sessionDir: SESSION_DIR })).toEqual({ scope: 'own' })
      const { realpathSync } = await import('fs')
      const real = realpathSync.native(tempFile)
      if (process.platform === 'darwin') {
        // /var → /private/var 别名是 macOS 专属（Linux 上 /private/var 不是
        // tmpdir 的别名，断言不适用）——第二形态仅在 darwin 断言。
        expect(real).not.toBe(tempFile) // only meaningful where /var is a symlink
        expect(resolveWriteScope(real, { sessionDir: SESSION_DIR })).toEqual({ scope: 'own' })
      } else {
        // 产物断言（审查 P3）：不再断言环境形状（real===tempFile 只在扁平
        // TMPDIR 成立），改断产品判定——解析后的形状同样判 own。
        expect(resolveWriteScope(real, { sessionDir: SESSION_DIR })).toEqual({ scope: 'own' })
      }
    } finally {
      rmSync(tempFile, { force: true })
    }
  })
})
