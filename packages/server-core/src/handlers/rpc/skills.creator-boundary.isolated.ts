import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import { access, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Workspace } from '@polo-ai/core/types'
import type {
  HandlerFn,
  RequestContext,
  RpcServer,
} from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'

const temporaryRoot = await mkdtemp(join(tmpdir(), 'creator-skill-rpc-'))
process.env.POLO_AI_CONFIG_DIR = join(temporaryRoot, 'private-config')
const workspaceOne: Workspace = {
  id: '11111111-1111-4111-8111-111111111111',
  name: '22222222-2222-4222-8222-22222222abcd',
  slug: 'workspace-one',
  rootPath: join(temporaryRoot, 'workspace-one'),
  createdAt: Date.now(),
}
const workspaceTwo: Workspace = {
  id: '22222222-2222-4222-8222-22222222abcd',
  name: 'Workspace Two',
  slug: 'workspace-two',
  rootPath: join(temporaryRoot, 'workspace-two'),
  createdAt: Date.now(),
}
const workspaceCaseCollision: Workspace = {
  id: '33333333-3333-4333-8333-333333333333',
  name: workspaceTwo.id.toUpperCase(),
  slug: 'workspace-case-collision',
  rootPath: join(temporaryRoot, 'workspace-case-collision'),
  createdAt: Date.now(),
}
await mkdir(workspaceOne.rootPath)
await mkdir(workspaceTwo.rootPath)
await mkdir(workspaceCaseCollision.rootPath)
await mkdir(process.env.POLO_AI_CONFIG_DIR, {recursive:true})
await writeFile(join(process.env.POLO_AI_CONFIG_DIR,'config.json'),JSON.stringify({workspaces:[workspaceOne,workspaceTwo,workspaceCaseCollision],activeWorkspaceId:workspaceOne.id,activeSessionId:null,authType:'api_key',adminUrl:'https://admin.example.com'}))
await writeFile(join(process.env.POLO_AI_CONFIG_DIR,'config-defaults.json'),JSON.stringify({defaults:{adminUrl:'https://admin.example.com'}}))
let workspaceOrder = [workspaceOne, workspaceTwo, workspaceCaseCollision]
const sessionId = 'session-one'
const secondSessionId = 'session-two'
let sessionWorkspaceId = workspaceOne.id
let sessionWorkingDirectory: string | undefined
let secondSessionWorkingDirectory: string | undefined

const [{
  RPC_CHANNELS,
}, {
  assertCreatorSkillCommitAllowed,
  registerSkillsHandlers,
  registerSessionsHandlers,
  shouldAttachAdminAuth,
  clearClientActiveSession,
}] = await Promise.all([
  import('@polo-ai/shared/protocol'),
  Promise.all([
    import('./skills'),
    import('./sessions'),
    import('./client-active-session'),
  ]).then(([skills, sessions, activeSession]) => ({
    ...skills,
    ...sessions,
    ...activeSession,
  })),
])

const handlers = new Map<string, HandlerFn>()
const server: RpcServer = {
  handle(channel, handler) {
    handlers.set(channel, handler)
  },
  push() {},
  async invokeClient() {
    return undefined
  },
  hasClientCapability() {
    return false
  },
  findClientsWithCapability() {
    return []
  },
}
const skillsBoundarySpace = 'skills-boundary-space'

const deps = {
  sessionManager: {
    getWorkspaces: () => workspaceOrder,
    getSession: async (requestedSessionId: string) => (
      requestedSessionId === sessionId
        ? {
            id: sessionId,
            workspaceId: sessionWorkspaceId,
            workingDirectory: sessionWorkingDirectory,
            productSpaceId: skillsBoundarySpace,
            accountId: trustedBoundaryAccountId,
          }
        : requestedSessionId === secondSessionId
          ? {
              id: secondSessionId,
              workspaceId: workspaceOne.id,
              workingDirectory: secondSessionWorkingDirectory,
              productSpaceId: skillsBoundarySpace,
              accountId: trustedBoundaryAccountId,
            }
        : null
    ),
    getSessions: () => [
      { id: sessionId, workspaceId: workspaceOne.id, productSpaceId: skillsBoundarySpace, accountId: trustedBoundaryAccountId, isProcessing: false },
      { id: secondSessionId, workspaceId: workspaceOne.id, productSpaceId: skillsBoundarySpace, accountId: trustedBoundaryAccountId, isProcessing: false },
    ],
    // Token ownership model: the registration is shell-owned and always
    // takes effect — the generation/epoch fences of main's per-workspace
    // single binding are superseded by the per-token CAS. 整合修复二轮 (C):
    // the method returns 是否生效 and the RPC layer binds the client active
    // session only after an effective registration — this stub models the
    // live-registration (true) side, exactly what the real SessionManager
    // returns for a non-tombstoned token.
    setActiveViewingSession() {
      return true
    },
  },
  oauthFlowStore: {},
  platform: {
    appRootPath: temporaryRoot,
    resourcesPath: temporaryRoot,
    isPackaged: false,
    appVersion: 'test',
    isDebugMode: true,
    logger: {
      info() {},
      warn() {},
      error() {},
      debug() {},
    },
    imageProcessor: {
      async getMetadata() {
        return null
      },
      async process() {
        return Buffer.from('')
      },
    },
  },
} as unknown as HandlerDeps
registerSessionsHandlers(server, deps)
registerSkillsHandlers(server, deps)

const ctx: RequestContext = {
  clientId: 'client-one',
  workspaceId: workspaceOne.id,
  webContentsId: null,
  signal: new AbortController().signal,
}

const installInput = {
  workspaceId: workspaceOne.id,
  operationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  grant: {
    artifactId: 'artifact-one',
    organizationId: 'organization-one',
    slug: 'safe-skill',
    version: '1.0.0',
    url: 'https://download.example.test/skill.zip',
    expiresAt: '2030-01-01T00:00:00.000Z',
    archiveChecksum: 'a'.repeat(64),
    contentDigest: 'b'.repeat(64),
    manifest: [],
    validationPolicy: {
      version: '1',
      maxArchiveBytes: 20 * 1024 * 1024,
      maxFileCount: 200,
      maxFileBytes: 5 * 1024 * 1024,
      maxExpandedBytes: 50 * 1024 * 1024,
    },
  },
}

const { setRuntimeActiveProductSpace, setRuntimeActiveProductSpaceAccount, setRuntimeOfflineReadOnly } = await import('../../runtime/product-space-executions')
const { setSyncTrustedProductSpaceAccountId, setTrustedProductSpaceAccountProvider } = await import('./trusted-product-space-account')

const trustedBoundaryAccountId = 'boundary-account'

beforeEach(async () => {
  const {bindCanonicalSkillContextResolver}=await import('../../runtime/canonical-skills')
  bindCanonicalSkillContextResolver(async scope=>({id:scope.productSpaceId,kind:'personal',accessMode:'active'} as any))
  setTrustedProductSpaceAccountProvider(async () => trustedBoundaryAccountId)
  // R32-2: the session fence reads the SYNCHRONOUS trusted account mirror.
  setSyncTrustedProductSpaceAccountId(trustedBoundaryAccountId)
  setRuntimeActiveProductSpaceAccount(trustedBoundaryAccountId)
  setRuntimeActiveProductSpace(skillsBoundarySpace)
  setRuntimeOfflineReadOnly(false)
  clearClientActiveSession(ctx.clientId)
  sessionWorkspaceId = workspaceOne.id
  sessionWorkingDirectory = undefined
  secondSessionWorkingDirectory = undefined
  const sessionCommand = handlers.get(RPC_CHANNELS.sessions.COMMAND)!
  await sessionCommand(ctx, sessionId, {
    type: 'setActiveViewing',
    workspaceId: workspaceOne.id,
  })
})

afterAll(async () => {
  clearClientActiveSession(ctx.clientId)
  await chmod(workspaceOne.rootPath, 0o755).catch(() => {})
  await rm(temporaryRoot, { recursive: true, force: true })
})

describe('Creator Skill workspace RPC boundary', () => {
  it('only attaches Admin auth to the configured origin or an equivalent loopback alias', () => {
    const adminOrigin = 'http://127.0.0.1:39121'

    expect(shouldAttachAdminAuth(
      'http://127.0.0.1:39121/api/artifacts/a/download/file',
      adminOrigin,
    )).toBe(true)
    expect(shouldAttachAdminAuth(
      'http://localhost:39121/api/artifacts/a/download/file',
      adminOrigin,
    )).toBe(true)
    expect(shouldAttachAdminAuth(
      'http://localhost:39122/api/artifacts/a/download/file',
      adminOrigin,
    )).toBe(false)
    expect(shouldAttachAdminAuth(
      'https://attacker.example/api/artifacts/a/download/file',
      adminOrigin,
    )).toBe(false)
  })

  it('allows an already-authorized archived install but blocks revocation and feature shutdown', () => {
    expect(() => assertCreatorSkillCommitAllowed({
      success: true,
      creatorSkillArtifacts: true,
      status: 'active',
    })).not.toThrow()
    expect(() => assertCreatorSkillCommitAllowed({
      success: true,
      creatorSkillArtifacts: true,
      status: 'archived',
    })).not.toThrow()
    expect(() => assertCreatorSkillCommitAllowed({
      success: true,
      creatorSkillArtifacts: true,
      status: 'revoked',
    })).toThrow(expect.objectContaining({
      code: 'artifact_version_revoked',
    }))
    expect(() => assertCreatorSkillCommitAllowed({
      success: true,
      creatorSkillArtifacts: false,
      status: 'active',
      errorCode: 'creator_skill_feature_disabled',
    })).toThrow(expect.objectContaining({
      code: 'creator_skill_feature_disabled',
    }))
  })

  it('binds target and mutations to the connection workspace', async () => {
    const getTarget = handlers.get(RPC_CHANNELS.creatorSkills.GET_TARGET)!
    const install = handlers.get(RPC_CHANNELS.creatorSkills.INSTALL)!
    const uninstall = handlers.get(RPC_CHANNELS.creatorSkills.UNINSTALL)!

    expect(await getTarget(ctx, { workspaceId: workspaceTwo.id })).toEqual({
      success: false,
      errorCode: 'workspace_context_mismatch',
    })
    const installResult = await install(ctx, {
      ...installInput,
      workspaceId: workspaceTwo.id,
    })
    expect(installResult).toMatchObject({
      success: false,
      errorCode: 'workspace_context_mismatch',
    })
    expect(installResult).not.toHaveProperty('message')
    expect(await uninstall(ctx, {
      workspaceId: workspaceTwo.id,
      operationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      slug: 'safe-skill',
    })).toMatchObject({
      success: false,
      errorCode: 'workspace_context_mismatch',
    })
  })

  it('resolves opaque IDs exactly despite name collisions and workspace order', async () => {
    const getTarget = handlers.get(RPC_CHANNELS.creatorSkills.GET_TARGET)!
    const collisionContext = {
      ...ctx,
      workspaceId: workspaceTwo.id,
    }
    const orders = [
      [workspaceOne, workspaceCaseCollision, workspaceTwo],
      [workspaceCaseCollision, workspaceTwo, workspaceOne],
      [workspaceTwo, workspaceOne, workspaceCaseCollision],
    ]

    for (const order of orders) {
      workspaceOrder = order
      expect(await getTarget(collisionContext, {
        workspaceId: workspaceTwo.id,
      })).toMatchObject({
        success: true,
        workspaceId: workspaceTwo.id,
        name: workspaceTwo.name,
        path: workspaceTwo.rootPath,
      })
    }
    expect(await getTarget(collisionContext, {
      workspaceId: workspaceTwo.id.toUpperCase(),
    })).toEqual({
      success: false,
      errorCode: 'workspace_context_mismatch',
    })
    workspaceOrder = [workspaceOne, workspaceTwo, workspaceCaseCollision]
  })

  // CNB runner（linux 容器）以 root 跑（-u root）：chmod 制造的不可写/不可读在 root 下失效，本用例的失败语义在 root 下不可构造——显式跳过（darwin/GHA 常规用户环境照常断言；CNB run cnb-76e-1kb47pr8l）。
  it.skipIf(process.getuid?.() === 0)('reports actual writability and rejects mutations for a read-only workspace', async () => {
    const getTarget = handlers.get(RPC_CHANNELS.creatorSkills.GET_TARGET)!
    const install = handlers.get(RPC_CHANNELS.creatorSkills.INSTALL)!
    const uninstall = handlers.get(RPC_CHANNELS.creatorSkills.UNINSTALL)!

    await chmod(workspaceOne.rootPath, 0o555)
    try {
      expect(await getTarget(ctx, { workspaceId: workspaceOne.id })).toMatchObject({
        success: true,
        writable: false,
      })
      const installResult = await install(ctx, installInput)
      expect(installResult).toMatchObject({
        success: false,
        errorCode: 'workspace_read_only',
      })
      expect(installResult).not.toHaveProperty('message')
      const uninstallResult = await uninstall(ctx, {
        workspaceId: workspaceOne.id,
        operationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        slug: 'safe-skill',
      })
      expect(uninstallResult).toMatchObject({
        success: false,
        errorCode: 'workspace_read_only',
      })
      expect(uninstallResult).not.toHaveProperty('message')
    } finally {
      await chmod(workspaceOne.rootPath, 0o755)
    }
  })

  it('derives the project directory from the bound session and rejects renderer paths', async () => {
    const install = handlers.get(RPC_CHANNELS.creatorSkills.INSTALL)!
    const projectDirectory = join(workspaceOne.rootPath, 'project')
    await mkdir(
      join(projectDirectory, '.agents', 'skills', installInput.grant.slug),
      { recursive: true },
    )
    sessionWorkingDirectory = projectDirectory
    try {
      const conflict = await install(ctx, installInput)
      expect(conflict).toMatchObject({
        success: false,
        errorCode: 'project_skill_conflict',
      })
      expect(conflict).not.toHaveProperty('path')
      expect(conflict).not.toHaveProperty('message', projectDirectory)

      const rendererPath = await install(ctx, {
        ...installInput,
        workingDirectory: projectDirectory,
      })
      expect(rendererPath).toMatchObject({
        success: false,
        errorCode: 'VALIDATION_ERROR',
      })
    } finally {
      sessionWorkingDirectory = undefined
    }
  })

  it('cannot select another session in the same workspace to bypass project conflicts', async () => {
    const install = handlers.get(RPC_CHANNELS.creatorSkills.INSTALL)!
    const sessionCommand = handlers.get(RPC_CHANNELS.sessions.COMMAND)!
    const conflictingProject = join(workspaceOne.rootPath, 'active-project')
    await mkdir(
      join(conflictingProject, '.agents', 'skills', installInput.grant.slug),
      { recursive: true },
    )
    sessionWorkingDirectory = conflictingProject

    expect(await install(ctx, {
      ...installInput,
      operationId: 'abababab-abab-4bab-8bab-abababababab',
    })).toMatchObject({
      success: false,
      errorCode: 'project_skill_conflict',
    })
    expect(await install(ctx, {
      ...installInput,
      sessionId: secondSessionId,
      operationId: 'acacacac-acac-4cac-8cac-acacacacacac',
    })).toMatchObject({
      success: false,
      errorCode: 'VALIDATION_ERROR',
    })

    await sessionCommand(ctx, secondSessionId, {
      type: 'setActiveViewing',
      workspaceId: workspaceOne.id,
    })
    const legitimatelySwitched = await install(ctx, {
      ...installInput,
      operationId: 'adadadad-adad-4dad-8dad-adadadadadad',
      grant: {
        ...installInput.grant,
        url: 'data:application/zip;base64,AA==',
      },
    })
    expect(legitimatelySwitched).toMatchObject({ success: false })
    expect(legitimatelySwitched).not.toMatchObject({
      errorCode: 'project_skill_conflict',
    })
  })

  it('rejects existing and missing session directories outside the workspace boundary', async () => {
    const install = handlers.get(RPC_CHANNELS.creatorSkills.INSTALL)!
    const outsideExisting = join(temporaryRoot, 'outside-project')
    await mkdir(outsideExisting)
    for (const [index, outsidePath] of [
      outsideExisting,
      join(temporaryRoot, 'outside-missing', 'project'),
    ].entries()) {
      sessionWorkingDirectory = outsidePath
      const result = await install(ctx, {
        ...installInput,
        operationId: `dddddddd-dddd-4ddd-8dd${index}-ddddddddddd${index}`,
      })
      expect(result).toMatchObject({
        success: false,
        errorCode: 'workspace_context_mismatch',
      })
      expect(result).not.toHaveProperty('path')
      expect(JSON.stringify(result)).not.toContain(outsidePath)
    }
    sessionWorkingDirectory = undefined

    sessionWorkspaceId = workspaceTwo.id
    try {
      expect(await install(ctx, {
        ...installInput,
        operationId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      })).toMatchObject({
        success: false,
        errorCode: 'workspace_context_mismatch',
      })
    } finally {
      sessionWorkspaceId = workspaceOne.id
    }
  })

  it('strictly rejects unsafe delete slugs before touching the workspace', async () => {
    const deleteSkill = handlers.get(RPC_CHANNELS.skills.DELETE)!
    const sentinel = join(workspaceOne.rootPath, 'workspace-sentinel.txt')
    await writeFile(sentinel, 'keep')
    const invalidSlugs = [
      '..',
      '../outside',
      temporaryRoot,
      '..\\outside',
      '../\\outside',
    ]

    for (const skillSlug of invalidSlugs) {
      await expect(deleteSkill(ctx, {
        workspaceId: workspaceOne.id,
        skillSlug,
      })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
      expect(await access(workspaceOne.rootPath).then(() => true, () => false)).toBe(true)
      expect(await access(sentinel).then(() => true, () => false)).toBe(true)
    }

    await expect(deleteSkill(ctx, {
      workspaceId: workspaceOne.id,
      skillSlug: 'safe-skill',
      unexpected: true,
    })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    expect(await access(workspaceOne.rootPath).then(() => true, () => false)).toBe(true)
    expect(await access(sentinel).then(() => true, () => false)).toBe(true)
  })

  it('never accepts an absolute Creator Skill backup path from the renderer', async () => {
    const deleteBackups = handlers.get(RPC_CHANNELS.creatorSkills.DELETE_BACKUPS)!
    const sentinel = join(workspaceOne.rootPath, 'backup-boundary-sentinel.txt')
    await writeFile(sentinel, 'keep')

    expect(await deleteBackups(ctx, {
      workspaceId: workspaceOne.id,
      path: temporaryRoot,
    })).toEqual({
      success: false,
      errorCode: 'VALIDATION_ERROR',
    })
    expect(await deleteBackups(ctx, {
      workspaceId: workspaceOne.id,
      backup: {
        slug: '..',
        backupId: '2026-07-30T00-00-00-000Z',
      },
    })).toEqual({
      success: false,
      errorCode: 'VALIDATION_ERROR',
    })
    expect(await access(workspaceOne.rootPath).then(() => true, () => false)).toBe(true)
    expect(await access(sentinel).then(() => true, () => false)).toBe(true)
  })
})

describe('Creator Skill ProductSpace scope gate', () => {
  it('closes every Skills entry without a trusted Admin session', async () => {
    setTrustedProductSpaceAccountProvider(async () => null)
    const getSkills = handlers.get(RPC_CHANNELS.skills.GET)!
    const getFiles = handlers.get(RPC_CHANNELS.skills.GET_FILES)!
    const install = handlers.get(RPC_CHANNELS.creatorSkills.INSTALL)!
    const refused = { code: 'PRODUCT_SPACE_CONTEXT_REQUIRED' }
    await expect(getSkills(ctx, workspaceOne.id)).rejects.toMatchObject(refused)
    await expect(getFiles(ctx, workspaceOne.id, 'safe-skill')).rejects.toMatchObject(refused)
    await expect(install(ctx, installInput)).rejects.toMatchObject(refused)
  })

  it('rejects a Skills scope whose fence belongs to another account', async () => {
    setTrustedProductSpaceAccountProvider(async () => 'account-other')
    const getSkills = handlers.get(RPC_CHANNELS.skills.GET)!
    const uninstall = handlers.get(RPC_CHANNELS.creatorSkills.UNINSTALL)!
    const refused = { code: 'PRODUCT_SPACE_CONTEXT_REQUIRED' }
    await expect(getSkills(ctx, workspaceOne.id)).rejects.toMatchObject(refused)
    await expect(uninstall(ctx, {
      workspaceId: workspaceOne.id,
      operationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      slug: 'safe-skill',
    })).rejects.toMatchObject(refused)
  })

  it('rejects Skills entry without a committed fence', async () => {
    setRuntimeActiveProductSpace(null)
    const getSkills = handlers.get(RPC_CHANNELS.skills.GET)!
    const getTarget = handlers.get(RPC_CHANNELS.creatorSkills.GET_TARGET)!
    const refused = { code: 'PRODUCT_SPACE_CONTEXT_REQUIRED' }
    await expect(getSkills(ctx, workspaceOne.id)).rejects.toMatchObject(refused)
    await expect(getTarget(ctx, { workspaceId: workspaceOne.id })).rejects.toMatchObject(refused)
  })

  it('keeps offline reads but refuses every offline skill mutation', async () => {
    setRuntimeOfflineReadOnly(true)
    const getSkills = handlers.get(RPC_CHANNELS.skills.GET)!
    const deleteSkill = handlers.get(RPC_CHANNELS.skills.DELETE)!
    const install = handlers.get(RPC_CHANNELS.creatorSkills.INSTALL)!
    const uninstall = handlers.get(RPC_CHANNELS.creatorSkills.UNINSTALL)!
    const deleteBackups = handlers.get(RPC_CHANNELS.creatorSkills.DELETE_BACKUPS)!
    const ignoreVersion = handlers.get(RPC_CHANNELS.creatorSkills.IGNORE_VERSION)!

    // Reads stay available in the offline read-only view.
    expect(Array.isArray(await getSkills(ctx, workspaceOne.id))).toBe(true)

    const offlineRejected = { code: 'OFFLINE_READ_ONLY' }
    await expect(deleteSkill(ctx, {
      workspaceId: workspaceOne.id,
      skillSlug: 'safe-skill',
    })).rejects.toMatchObject(offlineRejected)
    await expect(install(ctx, installInput)).rejects.toMatchObject(offlineRejected)
    await expect(uninstall(ctx, {
      workspaceId: workspaceOne.id,
      operationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      slug: 'safe-skill',
    })).rejects.toMatchObject(offlineRejected)
    await expect(deleteBackups(ctx, {
      workspaceId: workspaceOne.id,
      backup: { slug: 'safe-skill', backupId: '2026-07-30T00-00-00-000Z' },
    })).rejects.toMatchObject(offlineRejected)
    await expect(ignoreVersion(ctx, {
      workspaceId: workspaceOne.id,
      artifactId: 'artifact-one',
      version: '1.0.0',
      archiveChecksum: 'a'.repeat(64),
      ignoredVersion: '0.9.0',
    })).rejects.toMatchObject(offlineRejected)
  })
})

describe('Canonical Skill native production RPC', () => {
  it('install→real ledger→exact native uninstall uses scoped canonical identity and one network grant', async () => {
    const { createHash, randomUUID } = await import('node:crypto')
    const { zipSync, strToU8 } = await import('fflate')
    const { bindCanonicalSkillResolver } = await import('../../runtime/canonical-skills')
    const { readCanonicalSkillInstallations } = await import('@polo-ai/shared/creator-skills')
    const bundle = zipSync({ 'canonical-helper/SKILL.md': strToU8('---\nname: canonical-helper\ndescription: Production native RPC fixture.\n---\nOriginal bytes.\n') })
    let reads = 0, resolves = 0
    bindCanonicalSkillResolver(async (scope, selector) => {
      resolves++
      expect(scope.accountId).toBe(trustedBoundaryAccountId)
      expect(scope.productSpaceId).toBe(skillsBoundarySpace)
      return {
        context: { id: skillsBoundarySpace, kind: 'personal', accessMode: 'active' } as any,
        launch: { contractVersion: 1, productSpaceId: skillsBoundarySpace, catalogEntryId: 'canonical-entry', expiresAt: '2030-01-01T00:00:00.000Z', subject: { kind: 'artifact_instance', artifactType: 'skill', artifactInstanceId: 'canonical-work', versionId: 'canonical-version', version: '1.0.0' }, delivery: { kind: 'bundle', downloadUrl: 'https://authority.example/download', checksum: createHash('sha256').update(bundle).digest('hex'), sizeBytes: bundle.byteLength, runtime: 'static' } } as any,
        fetch: (async () => { reads++; return new Response(bundle) }) as unknown as typeof fetch,
        assertCurrent: async () => {},
      }
    })
    const install = handlers.get(RPC_CHANNELS.productSpace.INSTALL_SKILL)!
    const result = await install(ctx, { workspaceId: workspaceOne.id, catalogEntryId: 'canonical-entry', operationId: randomUUID() }) as any
    expect(result.success).toBe(true); expect(reads).toBe(1); expect(resolves).toBe(3)
    expect(result.installed.canonicalSource).toEqual({ accountId: trustedBoundaryAccountId, productSpaceId: skillsBoundarySpace, subjectKind: 'personal_artifact', subjectId: 'canonical-work', versionId: 'canonical-version' })
    expect(result.installed.organizationId).toBeUndefined()
    expect(await readCanonicalSkillInstallations(workspaceOne.rootPath, { accountId: trustedBoundaryAccountId, productSpaceId: skillsBoundarySpace })).toHaveLength(1)
    const uninstall = handlers.get(RPC_CHANNELS.productSpace.UNINSTALL_SKILL)!
    const removed = await uninstall(ctx, { workspaceId: workspaceOne.id, subjectKind: 'personal_artifact', subjectId: 'canonical-work', versionId: 'canonical-version', operationId: randomUUID() }) as any
    expect(removed.success).toBe(true)
    expect(await readCanonicalSkillInstallations(workspaceOne.rootPath, { accountId: trustedBoundaryAccountId, productSpaceId: skillsBoundarySpace })).toHaveLength(0)
  })
  it('renderer cannot provide organization, account, grant, native path or a foreign workspace', async () => {
    const install = handlers.get(RPC_CHANNELS.productSpace.INSTALL_SKILL)!
    for (const extra of [{ accountId: 'foreign' }, { organizationId: 'fake' }, { grant: installInput.grant }, { path: '/foreign' }]) expect(await install(ctx, { workspaceId: workspaceOne.id, catalogEntryId: 'entry', operationId: crypto.randomUUID(), ...extra })).toMatchObject({ success: false, errorCode: 'VALIDATION_ERROR' })
    expect(await install(ctx, { workspaceId: workspaceTwo.id, catalogEntryId: 'entry', operationId: crypto.randomUUID() })).toMatchObject({ success: false, errorCode: 'workspace_context_mismatch' })
  })
})

it('enterprise Skill enumeration excludes every inherited workspace Skill',async()=>{
  const {bindCanonicalSkillContextResolver}=await import('../../runtime/canonical-skills')
  bindCanonicalSkillContextResolver(async scope=>({id:scope.productSpaceId,kind:'enterprise',accessMode:'active'} as any))
  await mkdir(join(workspaceOne.rootPath,'skills/personal-helper'),{recursive:true})
  await writeFile(join(workspaceOne.rootPath,'skills/personal-helper/SKILL.md'),'---\nname: personal-helper\ndescription: Personal only.\n---\nPrivate instructions.')
  const rows=await handlers.get(RPC_CHANNELS.skills.GET)!(ctx,workspaceOne.id) as any[]
  expect(rows.some(row=>row.slug==='personal-helper')).toBe(false)
})

it('Skill files and host-open RPCs refuse traversal and enterprise inherited personal rows',async()=>{
  const {bindCanonicalSkillContextResolver}=await import('../../runtime/canonical-skills')
  bindCanonicalSkillContextResolver(async scope=>({id:scope.productSpaceId,kind:'enterprise',accessMode:'active'} as any))
  const foreign=join(workspaceOne.rootPath,'.polo/canonical-skills','f'.repeat(64),'skills/other-space')
  await mkdir(foreign,{recursive:true});await writeFile(join(foreign,'private-source.txt'),'other space private')
  const files=handlers.get(RPC_CHANNELS.skills.GET_FILES)!
  expect(await files(ctx,workspaceOne.id,`../.polo/canonical-skills/${'f'.repeat(64)}/skills/other-space`)).toEqual([])
  expect(await files(ctx,workspaceOne.id,'personal-helper')).toEqual([])
  expect(await handlers.get(RPC_CHANNELS.skills.GET)!(ctx,workspaceTwo.id)).toEqual([])
  await expect(handlers.get(RPC_CHANNELS.skills.OPEN_EDITOR)!(ctx,workspaceOne.id,'../foreign')).rejects.toThrow()
  await expect(handlers.get(RPC_CHANNELS.skills.OPEN_FINDER)!(ctx,workspaceOne.id,'personal-helper')).rejects.toThrow()
})
