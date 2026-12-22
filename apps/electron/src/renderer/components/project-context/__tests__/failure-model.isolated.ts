import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

/**
 * POO-383 U5 — the converged failure model's copy contracts (PFR-49/50/52):
 *
 * - PFR-49 前半: a DEAD NETWORK (transport loss / NETWORK_ERROR) reads
 *   「连不上服务器」 and never 「项目资料库暂时不可用」;
 * - PFR-49 后半: a SERVER OUTAGE (5xx / SERVER_ERROR) reads 「项目资料库暂时不可用」
 *   and never 「检查网络」/「连不上服务器」;
 * - PFR-50 (置位部分): a signin-class failure marks the first-class state,
 *   a success or a different scope's read clears it;
 * - PFR-52: a context-not-ready failure (PRODUCT_SPACE_CONTEXT_REQUIRED)
 *   reads 「项目信息还没准备好」 — never 「操作失败，请重试」.
 */

setupI18n()

GlobalRegistrator.register()

const { projectContextErrorKey } = await import('../useProjectAssets')
const { membersErrorKey } = await import('../useProjectMembers')
const {
  markProjectSigninRequired,
  clearProjectSigninRequired,
  isProjectSigninRequired,
  observeProjectScopeRead,
} = await import('../project-signin-state')
const {
  projectMembersScopeKey,
  requestProjectMembers,
  resetProjectMembersStoreForTests,
} = await import('../project-members-store')
const { resetProjectSigninStateForTests } = await import('../project-signin-state')

const SCOPE = {
  accountId: 'account-a',
  productSpaceId: 'space-org',
  organizationEnterpriseId: 'ent-org',
  projectId: 'pj-1',
}

beforeEach(async () => {
  await i18n.changeLanguage('zh-Hans')
  resetProjectMembersStoreForTests()
  resetProjectSigninStateForTests()
})

afterEach(() => {})

describe('PFR-49: the offline vs serviceUnavailable copy split', () => {
  it('a transport loss reads 连不上服务器 and never 服务暂时不可用', () => {
    // The codeless transport messages recover their whitelist codes through
    // the bridge's prefix fallback…
    const key = projectContextErrorKey(new Error('Not connected (channel: pc.LIST_ASSETS)'))
    expect(key).toBe('projectContext.failure.offline.message')
    const copy = i18n.t(key)
    expect(copy).toContain('连不上服务器')
    expect(copy).not.toContain('服务暂时不可用')
    // …and a coded NETWORK_ERROR classifies the same way.
    const coded = projectContextErrorKey(Object.assign(new Error('fetch failed'), { code: 'NETWORK_ERROR' }))
    expect(i18n.t(coded)).toContain('连不上服务器')
    expect(i18n.t(coded)).not.toContain('服务暂时不可用')
  })

  it('a server-side 5xx reads 项目资料库暂时不可用 and never 检查网络 / 连不上服务器', () => {
    const key = projectContextErrorKey(Object.assign(new Error('server exploded'), { code: 'SERVER_ERROR', status: 503 }))
    expect(key).toBe('projectContext.failure.serviceUnavailable.message')
    const copy = i18n.t(key)
    expect(copy).toContain('项目资料库暂时不可用')
    expect(copy).not.toContain('检查网络')
    expect(copy).not.toContain('连不上服务器')
    // A bare status-only failure lands on the same face.
    const statusOnly = projectContextErrorKey(Object.assign(new Error('boom'), { status: 500 }))
    expect(i18n.t(statusOnly)).toContain('项目资料库暂时不可用')
  })
})

describe('PFR-52: the context-not-ready face', () => {
  it('PRODUCT_SPACE_CONTEXT_REQUIRED reads 项目信息还没准备好, not 操作失败', () => {
    const key = membersErrorKey('PRODUCT_SPACE_CONTEXT_REQUIRED')
    expect(key).toBe('projectMembers.failure.contextNotReady.message')
    const copy = i18n.t(key)
    expect(copy).toContain('项目信息还没准备好')
    expect(copy).not.toContain('操作失败，请重试')
  })

  it('the pm mapper reaches the same face for a thrown context error', () => {
    const key = membersErrorKey('workspace_context_mismatch')
    expect(i18n.t(key)).toContain('项目信息还没准备好')
  })
})

describe('PFR-50 (置位部分): the first-class sign-in state', () => {
  it('a signin-class members failure marks the state; a same-scope success clears it', async () => {
    // POO-383 review F6: the store keys on the unified
    // acct::workspace::space::project form — the mark lands under THIS key.
    const storeKey = projectMembersScopeKey(SCOPE)!
    expect(storeKey).toBe('account-a::::space-org::pj-1')
    expect(isProjectSigninRequired(storeKey)).toBe(false)
    let fail = true
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        pmListProjectMembers: async () => {
          if (fail) throw Object.assign(new Error('revoked'), { code: 'TOKEN_REVOKED' })
          return {
            contractVersion: 'poo205-contract-r1',
            projectId: SCOPE.projectId,
            members: [],
          }
        },
      },
    })

    await expect(requestProjectMembers(SCOPE, 'force')).rejects.toThrow('revoked')
    expect(isProjectSigninRequired(storeKey)).toBe(true)

    // 本 scope 读成功清本 scope (review F6 — was the blind 任一读成功即清除).
    fail = false
    await requestProjectMembers(SCOPE, 'force')
    expect(isProjectSigninRequired(storeKey)).toBe(false)
  })

  it('a read starting for a DIFFERENT scope clears a standing verdict (切 scope 即清除)', () => {
    markProjectSigninRequired('account-a::ws-a::space-org::pj-1')
    expect(isProjectSigninRequired('account-a::ws-a::space-org::pj-1')).toBe(true)

    observeProjectScopeRead('account-b::ws-b::space-org::pj-2')
    expect(isProjectSigninRequired('account-a::ws-a::space-org::pj-1')).toBe(false)

    // The same scope's read does NOT clear its own verdict.
    markProjectSigninRequired('account-b::ws-b::space-org::pj-2')
    observeProjectScopeRead('account-b::ws-b::space-org::pj-2')
    expect(isProjectSigninRequired('account-b::ws-b::space-org::pj-2')).toBe(true)
  })

  it('POO-383 review F6: the clear is scope-COMPARED — B 读成功不清 A，A 读成功清 A', () => {
    markProjectSigninRequired('account-a::ws-a::space-org::pj-1')
    // Another scope's read success clears only ITS OWN scope: A stands.
    clearProjectSigninRequired('account-b::ws-b::space-org::pj-2')
    expect(isProjectSigninRequired('account-a::ws-a::space-org::pj-1')).toBe(true)

    // A's own success clears A.
    clearProjectSigninRequired('account-a::ws-a::space-org::pj-1')
    expect(isProjectSigninRequired('account-a::ws-a::space-org::pj-1')).toBe(false)
  })

  it('the state store clears explicitly', () => {
    markProjectSigninRequired('k')
    expect(isProjectSigninRequired('k')).toBe(true)
    // A non-matching clear is a no-op (review F6).
    clearProjectSigninRequired('other')
    expect(isProjectSigninRequired('k')).toBe(true)
    clearProjectSigninRequired('k')
    expect(isProjectSigninRequired('k')).toBe(false)
  })
})

describe('the converged wrappers keep the business-rule keys', () => {
  it('forbidden / personal-unavailable / stage codes keep their established keys', () => {
    expect(projectContextErrorKey(Object.assign(new Error('x'), { code: 'pc_forbidden' })))
      .toBe('projectContext.errors.forbidden')
    expect(projectContextErrorKey(Object.assign(new Error('x'), { code: 'pc_unavailable_in_personal' })))
      .toBe('projectContext.errors.unavailableInPersonal')
    // POO-383 copy-owner ruling: the CAS / trash-retention codes stay on
    // their business keys — never converged into the class copy.
    expect(projectContextErrorKey(Object.assign(new Error('x'), { code: 'pc_revision_conflict' })))
      .toBe('projectContext.errors.revisionConflict')
    expect(projectContextErrorKey(Object.assign(new Error('x'), { code: 'pc_trash_expired' })))
      .toBe('projectContext.errors.trashExpired')
    // The five pc_stage_* sentences are alive again (POO-210 keys, POO-383).
    expect(projectContextErrorKey(Object.assign(new Error('x'), { code: 'pc_stage_zip_too_large' })))
      .toBe('projectContext.errors.stageZipTooLarge')
    expect(projectContextErrorKey(Object.assign(new Error('x'), { code: 'pc_stage_write_failed' })))
      .toBe('projectContext.errors.stageWriteFailed')
    expect(projectContextErrorKey(Object.assign(new Error('x'), { code: 'pc_not_found' })))
      .toBe('projectContext.failure.fileNotFound.message')
  })

  it('POO-383 review F9: the produced codes with recovery-guidance copy read their DEDICATED keys', () => {
    // Product ruling: these sentences carry recovery guidance the generic
    // unknown-class copy would lose — each code asserts its own key once.
    expect(projectContextErrorKey(Object.assign(new Error('x'), { code: 'pc_read_only' })))
      .toBe('projectContext.errors.readOnly')
    expect(projectContextErrorKey(Object.assign(new Error('x'), { code: 'pc_validation_error' })))
      .toBe('projectContext.errors.validation')
    expect(projectContextErrorKey(Object.assign(new Error('x'), { code: 'VALIDATION_ERROR' })))
      .toBe('projectContext.errors.validation')
    expect(projectContextErrorKey(Object.assign(new Error('x'), { code: 'pc_feature_disabled' })))
      .toBe('projectContext.errors.featureDisabled')
    expect(projectContextErrorKey(Object.assign(new Error('x'), { code: 'pc_upload_expired' })))
      .toBe('projectContext.errors.uploadExpired')
    expect(projectContextErrorKey(Object.assign(new Error('x'), { code: 'pc_upload_not_found' })))
      .toBe('projectContext.errors.uploadNotFound')
    expect(projectContextErrorKey(Object.assign(new Error('x'), { code: 'pc_confirmed_required' })))
      .toBe('projectContext.errors.confirmedRequired')
    expect(projectContextErrorKey(Object.assign(new Error('x'), { code: 'pc_upload_failed' })))
      .toBe('projectContext.errors.uploadFailed')
    // The Downloads flow's dedicated sentence (review F2) rides the same table.
    expect(projectContextErrorKey(Object.assign(new Error('x'), { code: 'pc_download_failed' })))
      .toBe('projectContext.errors.downloadFailed')
  })

  it('the pm list wrapper keeps notFound / scopeChanged / spaceRequired / forbidden', () => {
    expect(membersErrorKey('prj_not_found')).toBe('projectMembers.error.notFound')
    expect(membersErrorKey('pm_scope_changed')).toBe('projectMembers.error.scopeChanged')
    expect(membersErrorKey('pm_unavailable_in_personal')).toBe('projectMembers.error.spaceRequired')
    expect(membersErrorKey('prj_forbidden')).toBe('projectMembers.error.forbidden')
    // …and the signin family reads the first-class copy.
    expect(membersErrorKey('pm_signin_required')).toBe('projectMembers.failure.signinRequired.message')
    expect(i18n.t('projectMembers.failure.signinRequired.message')).toContain('登录已失效')
  })

  it('the file-tab faces: offline keeps 连不上服务器, the new serviceUnavailable face exists, signin reads the first-class copy', () => {
    expect(i18n.t('browserArea.file.failure.offline')).toContain('连不上服务器')
    expect(i18n.t('browserArea.file.failure.serviceUnavailable')).toContain('项目资料库暂时不可用')
    expect(i18n.t('browserArea.file.failure.serviceUnavailable')).not.toContain('检查网络')
    expect(i18n.t('projectContext.failure.signinRequired.title')).toBe('登录已失效')
  })
})
