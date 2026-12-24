/**
 * POO-487 — the self-identity contract: schema tolerance for pre-avatar
 * servers (IDNC-05/09), the trim-1–64 name rule, and the path-style avatarUrl
 * guard (协调点: avatarUrl is `/api/avatars/<userId>?v=<sha>`, resolved via
 * session bearer — never a directly <img>-able URL).
 */
import { describe, expect, it } from 'bun:test'
import { AdminUserSchema, AdminLoginResponseSchema } from '../schemas'
import {
  MeProfileResponseSchema,
  hasAvatarImageSignature,
  isAvatarImagePath,
  parseMeProfileResponse,
  resolveAvatarMimeType,
  validateEnterpriseMembershipName,
  validateSelfDisplayName,
} from '../me-profile'
import {
  CLIENT_ENTERPRISE_CONTRACT_VERSION_R4,
  clientCollaborationRosterMemberSchema,
  clientColleagueOptionSchema,
  clientColleagueOptionsResponseR4Schema,
} from '../client-enterprise-contract'

describe('AdminUserSchema avatar tolerance (IDNC-09/IDNA-07 client half)', () => {
  it('a pre-avatar login payload parses with avatarUrl read as null', () => {
    const parsed = AdminLoginResponseSchema.safeParse({
      accessToken: 'a'.repeat(20),
      refreshToken: 'b'.repeat(20),
      expiresIn: 900,
      user: {
        id: 'user-1',
        username: 'admin',
        displayName: null,
        role: 'admin',
        groupIds: [],
      },
    })
    expect(parsed.success).toBe(true)
    if (parsed.success) expect(parsed.data.user.avatarUrl).toBeNull()
  })

  it('a path-style avatarUrl survives the schema; a malformed one degrades to null', () => {
    const base = {
      accessToken: 'a'.repeat(20),
      refreshToken: 'b'.repeat(20),
      expiresIn: 900,
    }
    const ok = AdminLoginResponseSchema.parse({
      ...base,
      user: { id: 'user-1', username: 'admin', displayName: '王工', avatarUrl: '/api/avatars/user-1?v=abcd1234', role: 'admin', groupIds: [] },
    })
    expect(ok.user.avatarUrl).toBe('/api/avatars/user-1?v=abcd1234')

    const bad = AdminUserSchema.safeParse({
      id: 'user-1', username: 'admin', displayName: null, avatarUrl: 42, role: 'admin', groupIds: [],
    })
    expect(bad.success).toBe(true)
    if (bad.success) expect(bad.data.avatarUrl).toBeNull()
  })

  it('AdminUserSchema type carries avatarUrl (compile-time contract)', () => {
    const user = AdminUserSchema.parse({ id: 'user-1', username: 'admin', displayName: null, role: 'admin', groupIds: [] })
    // The parsed shape must expose the field even when the wire omits it.
    expect('avatarUrl' in user).toBe(true)
  })
})

// POO-487 review fix: the contract module is again the byte-for-byte admin
// SOT export (the hand-edited `.catch(null)` tolerance is gone). The frozen
// legacy wire shape carries the identity keys EXPLICITLY — admin has always
// answered `displayName: null, avatarUrl: null` on this projection — so the
// schema stays strict: a null parses, a missing key is a contract breach.
describe('client-enterprise-contract avatarUrl open-up (名册/目录)', () => {
  it('colleague options accept a path-style avatarUrl and an explicit null', () => {
    const withAvatar = clientColleagueOptionSchema.safeParse({
      userId: '11111111-1111-4111-8111-111111111111',
      displayName: '王芳',
      avatarUrl: '/api/avatars/11111111-1111-4111-8111-111111111111?v=cafe01',
      projectState: 'joined',
    })
    expect(withAvatar.success).toBe(true)

    const withNull = clientColleagueOptionSchema.safeParse({
      userId: '11111111-1111-4111-8111-111111111111',
      displayName: null,
      avatarUrl: null,
      projectState: 'available',
    })
    expect(withNull.success).toBe(true)
    if (withNull.success) expect(withNull.data.avatarUrl).toBeNull()
  })

  it('roster members accept a path-style avatarUrl and an explicit null', () => {
    const withAvatar = clientCollaborationRosterMemberSchema.safeParse({
      userId: '22222222-2222-4222-8222-222222222222',
      displayName: '李明',
      avatarUrl: '/api/avatars/22222222-2222-4222-8222-222222222222?v=beef02',
      role: 'member',
      isSelf: true,
    })
    expect(withAvatar.success).toBe(true)

    const withNull = clientCollaborationRosterMemberSchema.safeParse({
      userId: '22222222-2222-4222-8222-222222222222',
      displayName: null,
      avatarUrl: null,
      role: 'owner',
      isSelf: false,
    })
    expect(withNull.success).toBe(true)
    if (withNull.success) expect(withNull.data.avatarUrl).toBeNull()
  })

  it('R4 negotiated envelope parses only with the exact contract version literal', () => {
    const base = {
      sourceState: 'available' as const,
      source: null,
      members: [],
      nextCursor: null,
    }
    const negotiated = clientColleagueOptionsResponseR4Schema.safeParse({
      ...base,
      contractVersion: CLIENT_ENTERPRISE_CONTRACT_VERSION_R4,
    })
    expect(negotiated.success).toBe(true)
    // Legacy payloads carry NO contractVersion — the R4 schema rejects them.
    expect(clientColleagueOptionsResponseR4Schema.safeParse(base).success).toBe(false)
    // Unknown negotiation values are the admin side's deterministic 409; the
    // client schema only admits the r4 literal.
    expect(clientColleagueOptionsResponseR4Schema.safeParse({
      ...base,
      contractVersion: 'poo196-client-enterprise-r9',
    }).success).toBe(false)
  })
})

describe('me profile contract (GET /api/me/profile)', () => {
  it('parses the full projection including per-space membership names (IDNC-03 data)', () => {
    const profile = parseMeProfileResponse({
      displayName: '王工',
      avatarUrl: '/api/avatars/user-1?v=abcd1234',
      phoneMasked: '139****1234',
      spaces: [
        { enterpriseId: 'ent-1', enterpriseName: '道客', name: '王工（企业端）' },
        { enterpriseId: 'ent-2', enterpriseName: '另一家', name: null },
      ],
    })
    expect(profile.displayName).toBe('王工')
    expect(profile.phoneMasked).toBe('139****1234')
    expect(profile.spaces).toHaveLength(2)
    expect(profile.spaces[0]?.name).toBe('王工（企业端）')
    expect(profile.spaces[1]?.name).toBeNull()
  })

  it('a pre-avatar / pre-phone server payload still parses (fields read null)', () => {
    const parsed = MeProfileResponseSchema.safeParse({
      displayName: '王工',
      spaces: [],
    })
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data.avatarUrl).toBeNull()
      expect(parsed.data.phoneMasked).toBeNull()
    }
  })

  it('a body without spaces fails closed (invalid_response)', () => {
    expect(() => parseMeProfileResponse({ displayName: 'x' })).toThrow()
  })
})

describe('self name validation (trim 1–64, 与建企 ownerName 同规)', () => {
  it('trims and accepts 1–64', () => {
    expect(validateSelfDisplayName('  王工 ')).toEqual({ ok: true, name: '王工' })
    expect(validateSelfDisplayName('x'.repeat(64)).ok).toBe(true)
  })

  it('rejects blank and over-long with distinct reasons', () => {
    expect(validateSelfDisplayName('   ')).toEqual({ ok: false, reason: 'blank' })
    expect(validateSelfDisplayName('x'.repeat(65))).toEqual({ ok: false, reason: 'too_long' })
    expect(validateEnterpriseMembershipName('')).toEqual({ ok: false, reason: 'blank' })
  })
})

describe('avatar image plumbing (path-style URL)', () => {
  it('accepts only same-origin /api/avatars/ paths with the ?v= sentinel', () => {
    expect(isAvatarImagePath('/api/avatars/user-1?v=abcd1234')).toBe(true)
    expect(isAvatarImagePath('/api/avatars/user_8ECSH8xT4GhEVCwj')).toBe(true)
    expect(isAvatarImagePath('https://admin.example.com/api/avatars/user-1')).toBe(false)
    expect(isAvatarImagePath('/api/avatars/../secrets')).toBe(false)
    expect(isAvatarImagePath('/api/me/profile')).toBe(false)
    expect(isAvatarImagePath('')).toBe(false)
    expect(isAvatarImagePath(null)).toBe(false)
  })

  it('magic-byte signature fails closed on wrong-format bytes', () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0])
    const text = new Uint8Array(1024).fill(0x41)
    expect(hasAvatarImageSignature(jpeg, 'image/jpeg')).toBe(true)
    expect(hasAvatarImageSignature(png, 'image/png')).toBe(true)
    expect(hasAvatarImageSignature(webp, 'image/webp')).toBe(true)
    expect(hasAvatarImageSignature(text, 'image/jpeg')).toBe(false)
    // A disallowed content-type fails even with valid bytes.
    expect(hasAvatarImageSignature(png, 'image/gif')).toBe(false)
  })

  it('avatar mime resolution accepts exactly jpeg/png/webp', () => {
    expect(resolveAvatarMimeType('image/jpeg')).toBe('image/jpeg')
    expect(resolveAvatarMimeType('image/png')).toBe('image/png')
    expect(resolveAvatarMimeType('image/webp')).toBe('image/webp')
    expect(resolveAvatarMimeType('Image/PNG; charset=x')).toBe('image/png')
    expect(resolveAvatarMimeType('image/gif')).toBeNull()
    expect(resolveAvatarMimeType(null)).toBeNull()
  })
})
