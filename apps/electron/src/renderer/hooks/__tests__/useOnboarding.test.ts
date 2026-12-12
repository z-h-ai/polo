import { describe, it, expect, mock, afterEach } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, StrictMode } from 'react'
import { i18n, setupI18n } from '@polo-ai/shared/i18n/setupI18n'
import {
  resolveSlugForMethod,
  apiSetupMethodToConnectionSetup,
  BASE_SLUG_FOR_METHOD,
  resolveInitialStep,
  resolveAdminLoginSuccessState,
  resolveAdminLoginFailureState,
  mapAdminLoginError,
  mapAdminPhoneAuthError,
  mapAdminBrowserLoginError,
  MAX_BROWSER_LOGIN_POLL_FAILURES,
  resolvePhoneAuthAvailability,
  sendPhoneAuthCodeWithChallenge,
  resolveAdminReloginState,
  resolveAdminKickedState,
  createAuthRequestGate,
  isCredentialStoreRecoveryAvailable,
  mapCredentialStoreResetFailure,
  useOnboarding,
} from '../useOnboarding'
import type { ApiSetupMethod, CredentialStoreResetOutcome, OnboardingState } from '@/components/onboarding'
import type { AdminUser } from '@polo-ai/shared/admin/types'
import type {
  AdminLoginResult,
  AdminPhoneAuthChallengeResult,
  AdminSendPhoneAuthCodeResult,
  AdminVerifyPhoneAuthCodeResult,
  SetupNeeds,
} from '../../../shared/types'

// Hook-level fencing tests need a DOM. Register only when no window exists
// yet (shared bun test process): another test file may have registered Happy
// DOM first. Pin a macOS userAgent — happy-dom defaults to a Windows one,
// which would flip `isWindows`/`PATH_SEP` in @/lib/platform for EVERY test
// file that runs after this one in the shared process.
if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}
const { renderHook, act, cleanup } = await import('@testing-library/react')

setupI18n()
// Pin the language: these assertions expect English strings, but the i18n
// singleton is shared across test files in a single-process run and other
// files may leave it on zh-Hans/es (navigator/locale detection also varies
// per environment). Without the pin, this file flakes on full-suite runs.
void i18n.changeLanguage('en')

// ============================================================
// resolveSlugForMethod
// ============================================================

describe('resolveSlugForMethod', () => {
  it('returns the base slug when it is available', () => {
    const slug = resolveSlugForMethod('anthropic_api_key', null, new Set())
    expect(slug).toBe('anthropic-api')
  })

  it('reuses editingSlug when editing an existing connection', () => {
    const slug = resolveSlugForMethod('anthropic_api_key', 'my-custom-slug', new Set(['anthropic-api']))
    expect(slug).toBe('my-custom-slug')
  })

  it('appends -2 when base slug is taken', () => {
    const slug = resolveSlugForMethod('anthropic_api_key', null, new Set(['anthropic-api']))
    expect(slug).toBe('anthropic-api-2')
  })

  it('appends -3 when both base and -2 are taken', () => {
    const slug = resolveSlugForMethod('anthropic_api_key', null, new Set(['anthropic-api', 'anthropic-api-2']))
    expect(slug).toBe('anthropic-api-3')
  })

  it('works for all setup methods', () => {
    const methods: ApiSetupMethod[] = [
      'anthropic_api_key', 'claude_oauth',
      'pi_chatgpt_oauth', 'pi_copilot_oauth', 'pi_api_key',
    ]
    for (const method of methods) {
      const slug = resolveSlugForMethod(method, null, new Set())
      expect(slug).toBe(BASE_SLUG_FOR_METHOD[method])
    }
  })
})

// ============================================================
// apiSetupMethodToConnectionSetup
// ============================================================

describe('apiSetupMethodToConnectionSetup', () => {
  it('anthropic_api_key includes credential, baseUrl, defaultModel, models', () => {
    const setup = apiSetupMethodToConnectionSetup(
      'anthropic_api_key',
      { credential: 'sk-ant-test', baseUrl: 'https://custom.api', connectionDefaultModel: 'claude-sonnet-4-6', models: ['model-a'] },
      null,
      new Set(),
    )
    expect(setup.slug).toBe('anthropic-api')
    expect(setup.credential).toBe('sk-ant-test')
    expect(setup.baseUrl).toBe('https://custom.api')
    expect(setup.defaultModel).toBe('claude-sonnet-4-6')
    expect(setup.models).toEqual(['model-a'])
  })

  it('claude_oauth includes only credential', () => {
    const setup = apiSetupMethodToConnectionSetup(
      'claude_oauth',
      { credential: 'oauth-token-123' },
      null,
      new Set(),
    )
    expect(setup.slug).toBe('claude-max')
    expect(setup.credential).toBe('oauth-token-123')
    expect(setup.baseUrl).toBeUndefined()
  })

  it('pi_chatgpt_oauth maps to chatgpt-plus slug', () => {
    const setup = apiSetupMethodToConnectionSetup('pi_chatgpt_oauth', {}, null, new Set())
    expect(setup.slug).toBe('chatgpt-plus')
  })

  it('pi_copilot_oauth maps to github-copilot slug', () => {
    const setup = apiSetupMethodToConnectionSetup('pi_copilot_oauth', {}, null, new Set())
    expect(setup.slug).toBe('github-copilot')
  })

  it('pi_api_key includes piAuthProvider and modelSelectionMode', () => {
    const setup = apiSetupMethodToConnectionSetup(
      'pi_api_key',
      {
        credential: 'sk-pi',
        piAuthProvider: 'anthropic',
        modelSelectionMode: 'userDefined3Tier',
      },
      null,
      new Set(),
    )
    expect(setup.slug).toBe('pi-api-key')
    expect(setup.credential).toBe('sk-pi')
    expect(setup.piAuthProvider).toBe('anthropic')
    expect(setup.modelSelectionMode).toBe('userDefined3Tier')
  })

  it('uses editingSlug when editing', () => {
    const setup = apiSetupMethodToConnectionSetup(
      'anthropic_api_key',
      { credential: 'sk-ant' },
      'existing-connection',
      new Set(['anthropic-api']),
    )
    expect(setup.slug).toBe('existing-connection')
  })

  it('generates unique slug when base is taken', () => {
    const setup = apiSetupMethodToConnectionSetup(
      'claude_oauth',
      {},
      null,
      new Set(['claude-max']),
    )
    expect(setup.slug).toBe('claude-max-2')
  })
})

// ============================================================
// Reauth slug regression tests
// ============================================================

describe('reauth slug resolution', () => {
  it('slug override wins over null editingSlug (stale closure scenario)', () => {
    // Simulates the reauth bug: editingSlug is null (stale closure),
    // but connectionSlugOverride provides the correct slug.
    const existingSlugs = new Set(['chatgpt-plus'])

    // Without override: generates -2 (the bug)
    const wrongSlug = resolveSlugForMethod('pi_chatgpt_oauth', null, existingSlugs)
    expect(wrongSlug).toBe('chatgpt-plus-2')

    // With override: reuses existing slug (the fix)
    const correctSlug = resolveSlugForMethod('pi_chatgpt_oauth', 'chatgpt-plus', existingSlugs)
    expect(correctSlug).toBe('chatgpt-plus')
  })

  it('apiSetupMethodToConnectionSetup uses override slug for reauth', () => {
    const existingSlugs = new Set(['chatgpt-plus'])
    const setup = apiSetupMethodToConnectionSetup(
      'pi_chatgpt_oauth',
      {},
      'chatgpt-plus',  // override slug (reauth)
      existingSlugs,
    )
    expect(setup.slug).toBe('chatgpt-plus')
  })

  it('new connection flow still generates unique slugs when base is taken', () => {
    const existingSlugs = new Set(['chatgpt-plus'])
    const setup = apiSetupMethodToConnectionSetup(
      'pi_chatgpt_oauth',
      {},
      null,  // no editing slug (new connection)
      existingSlugs,
    )
    expect(setup.slug).toBe('chatgpt-plus-2')
  })

  it('copilot reauth uses override slug', () => {
    const existingSlugs = new Set(['github-copilot'])
    const slug = resolveSlugForMethod('pi_copilot_oauth', 'github-copilot', existingSlugs)
    expect(slug).toBe('github-copilot')
  })
})

// ============================================================
// Admin onboarding flow
// ============================================================

function adminState(overrides: Partial<OnboardingState> = {}): OnboardingState {
  return {
    step: 'admin-login',
    loginStatus: 'idle',
    credentialStatus: 'idle',
    completionStatus: 'saving',
    apiSetupMethod: null,
    isExistingUser: false,
    ...overrides,
  }
}

describe('admin onboarding flow', () => {
  it('starts at admin-login when admin login is required', () => {
    const setupNeeds: SetupNeeds = {
      needsBillingConfig: false,
      needsCredentials: false,
      needsAdminLogin: true,
      isFullyConfigured: false,
    }

    expect(resolveInitialStep(setupNeeds, 'provider-select')).toBe('admin-login')
  })

  it('keeps authentication success separate from application readiness', () => {
    const next = resolveAdminLoginSuccessState(adminState({ loginStatus: 'waiting' }))

    expect(next.step).toBe('admin-login')
    expect(next.loginStatus).toBe('success')
    expect(next.completionStatus).toBe('saving')
    expect(next.errorMessage).toBeUndefined()
  })

  it('maps admin login failure to a localized error message', () => {
    const next = resolveAdminLoginFailureState(
      adminState({ loginStatus: 'waiting' }),
      { success: false, errorCode: 'INVALID_CREDENTIALS' },
    )

    expect(next.step).toBe('admin-login')
    expect(next.loginStatus).toBe('error')
    expect(next.errorMessage).toBe('Username or password is incorrect.')
  })

  it('maps stable phone auth errors without exposing server messages', () => {
    expect(mapAdminPhoneAuthError({
      success: false,
      errorCode: 'verification_code_expired',
      message: 'internal provider detail',
    })).toBe('The verification code has expired. Request a new one.')

    expect(mapAdminPhoneAuthError({
      success: false,
      errorCode: 'sms_rate_limited',
      retryAfter: 42,
    })).toBe('Too many requests. Try again in 42 seconds.')

    expect(mapAdminPhoneAuthError({
      success: false,
      errorCode: 'phone_auth_configuration_error',
      message: 'secret stack',
      status: 503,
    })).toBe('Phone verification is temporarily unavailable. Please try again later.')

    expect(mapAdminPhoneAuthError({
      success: false,
      errorCode: 'invalid_credentials',
      message: 'challenge verifier secret detail',
    })).toBe('Verification challenge failed. Please try again.')

    // POO-151: a failed/timed-out or user-closed in-app challenge shares the
    // retryable challenge copy, not "temporarily unavailable".
    expect(mapAdminPhoneAuthError({
      success: false,
      errorCode: 'phone_auth_challenge_failed',
    })).toBe('Verification challenge failed. Please try again.')
    expect(mapAdminPhoneAuthError({
      success: false,
      errorCode: 'phone_auth_challenge_cancelled',
    })).toBe('Verification challenge failed. Please try again.')
  })

  it('maps all 5xx login and phone failures before business codes or messages', () => {
    expect(mapAdminLoginError({
      errorCode: 'INVALID_CREDENTIALS',
      message: 'sensitive upstream credential detail',
      status: 500,
    })).toBe(i18n.t('onboarding.adminLogin.genericError'))

    expect(mapAdminPhoneAuthError({
      errorCode: 'verification_code_expired',
      message: 'sensitive provider stack',
      status: 500,
    })).toBe(i18n.t('onboarding.adminLogin.phoneAuthUnavailable'))

    expect(mapAdminPhoneAuthError({
      errorCode: 'sms_rate_limited',
      message: 'sensitive rate-limit backend detail',
      retryAfter: 86_400,
      status: 503,
    })).toBe(i18n.t('onboarding.adminLogin.phoneAuthUnavailable'))
  })

  it('falls back to password login when no real challenge issuer is configured', () => {
    expect(resolvePhoneAuthAvailability(true, undefined, true)).toBe(false)
    const provider = async (): Promise<AdminPhoneAuthChallengeResult> => ({ success: true, challengeToken: 'signed-token' })
    expect(resolvePhoneAuthAvailability(false, provider, true)).toBe(false)
    expect(resolvePhoneAuthAvailability(true, provider, false)).toBe(false)
    expect(resolvePhoneAuthAvailability(true, provider, true)).toBe(true)
  })

  it('does not send a code without an issuer-signed challenge token', async () => {
    const send = mock(async () => ({
      success: true as const,
      accepted: true,
      expiresIn: 300,
      resendAfter: 60,
    }))

    expect(await sendPhoneAuthCodeWithChallenge('13800138000', undefined, send)).toEqual({
      success: false,
      errorCode: 'phone_auth_configuration_error',
    })
    expect(send).not.toHaveBeenCalled()
  })

  it('passes the opaque challenge token through without transforming it', async () => {
    const send = mock(async () => ({
      success: true as const,
      accepted: true,
      expiresIn: 300,
      resendAfter: 47,
    }))

    const result = await sendPhoneAuthCodeWithChallenge(
      '13800138000',
      async () => ({ success: true, challengeToken: 'issuer-signed-opaque-token' }),
      send,
    )

    expect(result).toMatchObject({ success: true, resendAfter: 47 })
    expect(send).toHaveBeenCalledWith('13800138000', 'issuer-signed-opaque-token')
  })

  for (const errorCode of [
    'phone_auth_configuration_error',
    'phone_auth_challenge_failed',
    'phone_auth_challenge_cancelled',
  ] as const) {
    it(`preserves ${errorCode} without sending an SMS`, async () => {
      const send = mock(async () => ({ success: true as const, accepted: true, expiresIn: 300, resendAfter: 60 }))
      const result = await sendPhoneAuthCodeWithChallenge(
        '13800138000',
        async () => ({ success: false, errorCode }),
        send,
      )
      expect(result).toEqual({ success: false, errorCode })
      expect(mapAdminPhoneAuthError(result)).toBe(i18n.t(
        errorCode === 'phone_auth_configuration_error'
          ? 'onboarding.adminLogin.phoneAuthUnavailable'
          : 'onboarding.adminLogin.challengeFailed',
      ))
      expect(send).not.toHaveBeenCalled()
    })
  }

  it('rejects empty challenge tokens and thrown providers without sending an SMS', async () => {
    const send = mock(async () => ({ success: true as const, accepted: true, expiresIn: 300, resendAfter: 60 }))
    for (const provider of [
      async (): Promise<AdminPhoneAuthChallengeResult> => ({ success: true, challengeToken: '  ' }),
      async (): Promise<AdminPhoneAuthChallengeResult> => { throw new Error('challenge failed') },
    ]) {
      expect(await sendPhoneAuthCodeWithChallenge('13800138000', provider, send)).toEqual({
        success: false, errorCode: 'phone_auth_challenge_failed',
      })
    }
    expect(send).not.toHaveBeenCalled()
  })

  it('moves from kicked back to admin-login when relogin is requested', () => {
    const next = resolveAdminReloginState(adminState({
      step: 'admin-kicked',
      phoneAuthEnabled: true,
      errorMessage: 'stale error',
    }))

    expect(next.step).toBe('admin-login')
    expect(next.loginStatus).toBe('idle')
    expect(next.phoneAuthEnabled).toBeUndefined()
    expect(next.errorMessage).toBeUndefined()
  })

  it('carries the session-expired copy into the login step after an idle expiry', () => {
    // POO-314 review F1 flow: the boot/sync VALIDATE answers
    // `{ loggedIn:false, errorCode:'TOKEN_EXPIRED' }`, App routes the relogin
    // with the mapped copy, and the login step shows it instead of a blank
    // error line. Pairs with the server-side errorCode assertion in
    // packages/server-core admin.test.ts.
    const copy = mapAdminLoginError({ errorCode: 'TOKEN_EXPIRED' })
    const next = resolveAdminReloginState(adminState({
      step: 'complete',
      loginStatus: 'success',
    }), copy)

    expect(next.step).toBe('admin-login')
    expect(next.loginStatus).toBe('idle')
    expect(next.errorMessage).toBe(copy)
    expect(next.errorMessage).toBe(i18n.t('onboarding.adminLogin.sessionExpired'))
    expect(next.errorMessage).not.toBe(i18n.t('onboarding.adminLogin.genericError'))
    // Every other entry point stays blank.
    expect(resolveAdminReloginState(adminState({ step: 'admin-kicked' })).errorMessage).toBeUndefined()
  })

  it('moves to admin-kicked when the revoked-token signal is shown', () => {
    const next = resolveAdminKickedState(adminState({
      step: 'complete',
      loginStatus: 'success',
      errorMessage: 'stale error',
    }))

    expect(next.step).toBe('admin-kicked')
    expect(next.loginStatus).toBe('idle')
    expect(next.errorMessage).toBeUndefined()
  })
})

// ============================================================
// P70-AUTH-01: suspended/revoked/invalidated rejections map to
// stable localized copy — server messages are never surfaced.
// ============================================================

describe('admin login rejection mapping', () => {
  for (const language of ['zh-Hans', 'en']) {
    it(`localizes typed transport and safe protocol failures in ${language} without changing denial precedence`, async () => {
      await i18n.changeLanguage(language)
      try {
        for (const errorCode of ['TIMEOUT', 'NETWORK_ERROR']) {
          const failure = { errorCode, message: 'Admin request timed out' }
          expect(mapAdminLoginError(failure)).toBe(i18n.t('onboarding.adminLogin.networkError'))
          expect(mapAdminPhoneAuthError(failure)).toBe(i18n.t('onboarding.adminLogin.networkError'))
        }
        // POO-223: an unrecognized code keeps the generic copy but shows the
        // code; the server message is still never surfaced.
        for (const failure of [
          { errorCode: 'UNKNOWN_ERROR', message: 'Admin request failed' },
          { errorCode: 'FORBIDDEN', status: 403, message: 'Admin request is not permitted' },
        ]) {
          expect(mapAdminLoginError(failure)).toBe(
            i18n.t('onboarding.adminLogin.genericErrorWithCode', { code: failure.errorCode }),
          )
          expect(mapAdminLoginError(failure)).toContain(failure.errorCode)
          expect(mapAdminLoginError(failure)).not.toContain(failure.message)
        }
        expect(mapAdminLoginError(new Error('Safe protocol diagnostic'))).toBe(i18n.t('onboarding.adminLogin.genericError'))
        expect(mapAdminLoginError({ errorCode: 'invalid_credentials', status: 401 })).toBe(i18n.t('onboarding.adminLogin.invalidCredentials'))
        expect(mapAdminLoginError({ errorCode: 'account_disabled', status: 403 })).toBe(i18n.t('onboarding.adminLogin.accountDisabled'))
        // POO-314: an idle-expired session gets the dedicated「登录已过期」copy.
        expect(mapAdminLoginError({ errorCode: 'TOKEN_EXPIRED', status: 401 })).toBe(i18n.t('onboarding.adminLogin.sessionExpired'))
        expect(mapAdminLoginError({ errorCode: 'token_expired' })).toBe(i18n.t('onboarding.adminLogin.sessionExpired'))
        expect(mapAdminLoginError({ errorCode: 'TIMEOUT', status: 503 })).toBe(i18n.t('onboarding.adminLogin.genericError'))
        expect(mapAdminPhoneAuthError({ errorCode: 'TIMEOUT', status: 503 })).toBe(i18n.t('onboarding.adminLogin.phoneAuthUnavailable'))
      } finally {
        await i18n.changeLanguage('en')
      }
    })
  }

  it('maps 401 and session-invalid codes to the stable sign-in failure copy', () => {
    const expected = i18n.t('onboarding.adminLogin.genericError')

    expect(mapAdminLoginError({
      errorCode: 'UNAUTHORIZED',
      message: 'Admin session is no longer valid',
      status: 401,
    })).toBe(expected)
    expect(mapAdminLoginError({ errorCode: 'TOKEN_REVOKED' })).toBe(expected)
    // POO-314: TOKEN_EXPIRED no longer shares the generic copy.
    expect(mapAdminLoginError({ errorCode: 'TOKEN_EXPIRED' })).toBe(i18n.t('onboarding.adminLogin.sessionExpired'))
    expect(mapAdminLoginError({ errorCode: 'INVALID_TOKEN' })).toBe(expected)
    expect(mapAdminLoginError({ status: 401 })).toBe(expected)
  })

  it('localizes the idle-expired session copy in every locale', async () => {
    // POO-314: zh-Hans must carry the exact「登录已过期」wording; the other
    // locales must resolve their own non-empty translation.
    const expectedByLocale: Record<string, string> = {
      'zh-Hans': '登录已过期，请重新登录后继续使用。',
      en: 'Your session has expired. Please sign in again to continue.',
    }
    for (const language of Object.keys(expectedByLocale)) {
      await i18n.changeLanguage(language)
      expect(mapAdminLoginError({ errorCode: 'token_expired' })).toBe(expectedByLocale[language]!)
    }
    for (const language of ['de', 'es', 'hu', 'ja', 'pl']) {
      await i18n.changeLanguage(language)
      const copy = mapAdminLoginError({ errorCode: 'TOKEN_EXPIRED' })
      expect(copy).toBe(i18n.t('onboarding.adminLogin.sessionExpired'))
      expect(copy.length).toBeGreaterThan(0)
      expect(copy).not.toBe(i18n.t('onboarding.adminLogin.genericError'))
    }
    await i18n.changeLanguage('en')
  })

  it('maps suspended membership/organization denials to the account-disabled copy', () => {
    const expected = i18n.t('onboarding.adminLogin.accountDisabled')

    expect(mapAdminLoginError({ errorCode: 'MEMBERSHIP_SUSPENDED' })).toBe(expected)
    expect(mapAdminLoginError({ errorCode: 'MEMBERSHIP_REMOVED' })).toBe(expected)
    expect(mapAdminLoginError({
      errorCode: 'ORGANIZATION_UNAVAILABLE',
      message: 'internal organization detail',
    })).toBe(expected)
    expect(mapAdminLoginError({ errorCode: 'ACCOUNT_DISABLED' })).toBe(expected)
  })

  it('keeps wrong-password copy when the real chain reports 401 with a business code', () => {
    // The server login route answers wrong passwords with 401 while keeping
    // the business errorCode — the bare-401 fallback must not shadow it.
    expect(mapAdminLoginError({
      errorCode: 'invalid_credentials',
      message: 'Invalid username or password',
      status: 401,
    })).toBe(i18n.t('onboarding.adminLogin.invalidCredentials'))

    expect(mapAdminLoginError({
      errorCode: 'account_disabled',
      status: 401,
    })).toBe(i18n.t('onboarding.adminLogin.accountDisabled'))

    expect(mapAdminLoginError({
      errorCode: 'membership_suspended',
      status: 401,
    })).toBe(i18n.t('onboarding.adminLogin.accountDisabled'))
  })
})

// ============================================================
// P70-AUTH-03: login session owner epoch fence.
// ============================================================

describe('createAuthRequestGate', () => {
  it('keeps a captured epoch current until the gate is cancelled', () => {
    const gate = createAuthRequestGate()
    const stale = gate.begin()

    expect(gate.isCurrent(stale)).toBe(true)

    gate.cancel()
    expect(gate.isCurrent(stale)).toBe(false)

    const fresh = gate.begin()
    expect(gate.isCurrent(fresh)).toBe(true)
    expect(fresh).not.toBe(stale)
  })

  it('stays usable after repeated cancellations', () => {
    const gate = createAuthRequestGate()
    gate.cancel()
    gate.cancel()

    const epoch = gate.begin()
    expect(gate.isCurrent(epoch)).toBe(true)

    gate.cancel()
    expect(gate.isCurrent(epoch)).toBe(false)
  })
})

// ============================================================
// P70-AUTH-03 hook behaviour: single-flight submits, cancellation
// and stale receipts (useOnboarding + mocked electronAPI).
// ============================================================

function makeDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function adminUser(id: string): AdminUser {
  return { id, username: id, displayName: null, role: 'admin', groupIds: [] }
}

const ADMIN_SETUP_NEEDS: SetupNeeds = {
  needsBillingConfig: false,
  needsCredentials: false,
  needsAdminLogin: true,
  isFullyConfigured: false,
}

function installElectronApi(overrides: Record<string, unknown> = {}): void {
  const base = {
    checkGitBash: async () => ({ platform: 'darwin', found: true }),
    adminGetAuthConfig: async () => ({ phoneAuthEnabled: false }),
    adminGetPhoneAuthChallengeConfig: async () => ({
      success: false as const,
      errorCode: 'phone_auth_configuration_error',
    }),
    adminLogin: async () => ({ success: false as const, errorCode: 'UNKNOWN_ERROR' }),
    adminSendPhoneAuthCode: async () => ({ success: false as const, errorCode: 'NETWORK_ERROR' }),
    adminVerifyPhoneAuthCode: async () => ({
      success: false as const,
      errorCode: 'verification_code_invalid',
    }),
    clearClaudeOAuthState: async () => undefined,
  }
  ;(window as unknown as { electronAPI: unknown }).electronAPI = { ...base, ...overrides }
}

function renderAdminLoginHooks(
  handlers: {
    onComplete?: () => void
    onAdminAuthenticated?: (intent: { accountId: string; isCurrent: () => boolean }) => void
    onDismiss?: () => void
    onConfigSaved?: () => void
    phoneAuthChallengeProvider?: () => Promise<AdminPhoneAuthChallengeResult>
    initialStep?: 'welcome' | 'admin-login'
  } = {},
) {
  return renderHook(() => useOnboarding({
    onComplete: handlers.onComplete ?? (() => {}),
    onAdminAuthenticated: handlers.onAdminAuthenticated,
    initialSetupNeeds: ADMIN_SETUP_NEEDS,
    initialStep: handlers.initialStep,
    onDismiss: handlers.onDismiss,
    onConfigSaved: handlers.onConfigSaved,
    phoneAuthChallengeProvider: handlers.phoneAuthChallengeProvider,
  }))
}

describe('admin login session fencing (hook)', () => {
  afterEach(() => {
    cleanup()
    delete (window as unknown as { electronAPI?: unknown }).electronAPI
  })

  for (const method of ['password', 'phone'] as const) {
    it(`${method} hands off once in StrictMode without a finish click or another auth write`, async () => {
      const adminLogin = mock(async () => ({ success: true, user: adminUser('user-a') }))
      const adminVerifyPhoneAuthCode = mock(async () => ({ success: true, user: adminUser('user-a'), isNewUser: true }))
      installElectronApi({ adminLogin, adminVerifyPhoneAuthCode })
      const onComplete = mock(() => {})
      const onAdminAuthenticated = mock((_intent: { accountId: string; isCurrent: () => boolean }) => {})
      const { result } = renderHook(() => useOnboarding({
        onComplete,
        onAdminAuthenticated,
        initialSetupNeeds: ADMIN_SETUP_NEEDS,
      }), { wrapper: ({ children }) => createElement(StrictMode, null, children) })
      const submit = () => method === 'password'
        ? result.current.handleAdminLogin('user-a', 'pw')
        : result.current.handleAdminVerifyPhoneCode('13800138000', '123456')
      await act(async () => { await submit() })
      expect(onAdminAuthenticated).toHaveBeenCalledTimes(1)
      const intent = onAdminAuthenticated.mock.calls[0]![0]
      expect(intent.accountId).toBe('user-a')
      expect(intent.isCurrent()).toBe(true)
      expect(result.current.state.step).toBe('admin-login')
      expect(result.current.state.completionStatus).toBe('saving')
      await act(async () => { await submit(); result.current.handleFinish() })
      expect(onAdminAuthenticated).toHaveBeenCalledTimes(1)
      expect(onComplete).not.toHaveBeenCalled()
      expect(method === 'password' ? adminLogin : adminVerifyPhoneAuthCode).toHaveBeenCalledTimes(1)
      act(() => result.current.handleAdminRelogin())
      expect(intent.isCurrent()).toBe(false)
      await act(async () => { await submit() })
      expect(onAdminAuthenticated).toHaveBeenCalledTimes(2)
      // Same account after relogin is a new intent; the old receipt stays stale (ABA).
      expect(intent.isCurrent()).toBe(false)
    })
  }

  it('retains the manual completion checkpoint for a non-admin welcome flow', async () => {
    installElectronApi()
    const onComplete = mock(() => {})
    const onAdminAuthenticated = mock(() => {})
    const { result } = renderHook(() => useOnboarding({ onComplete, onAdminAuthenticated }))
    await act(async () => {})
    await act(async () => { await result.current.handleContinue() })
    expect(result.current.state.step).toBe('complete')
    expect(result.current.state.completionStatus).toBe('complete')
    expect(onComplete).not.toHaveBeenCalled()
    act(() => result.current.handleFinish())
    expect(onComplete).toHaveBeenCalledTimes(1)
    expect(onAdminAuthenticated).not.toHaveBeenCalled()
  })

  it('rejects a receipt after the hook unmounts', async () => {
    const pending = makeDeferred<AdminLoginResult>()
    installElectronApi({ adminLogin: () => pending.promise })
    const onComplete = mock(() => {})
    const { result, unmount } = renderAdminLoginHooks({ onComplete })
    await act(async () => { void result.current.handleAdminLogin('user-a', 'pw') })
    unmount()
    await act(async () => { pending.resolve({ success: true, user: adminUser('user-a') }); await pending.promise })
    expect(onComplete).not.toHaveBeenCalled()
  })

  it('keeps a typed password timeout failed until an explicit same-account retry succeeds', async () => {
    const adminLogin = mock(async () => ({ success: false as const, errorCode: 'TIMEOUT', message: 'Admin request timed out' }))
    installElectronApi({ adminLogin })
    const onConfigSaved = mock(() => {})
    const { result } = renderAdminLoginHooks({ onConfigSaved })
    await act(async () => { await result.current.handleAdminLogin('user-a', 'pw') })
    expect(result.current.state.step).toBe('admin-login')
    expect(result.current.state.loginStatus).toBe('error')
    expect(result.current.state.errorMessage).toBe(i18n.t('onboarding.adminLogin.networkError'))
    expect(adminLogin).toHaveBeenCalledTimes(1)
    expect(onConfigSaved).not.toHaveBeenCalled()
    const retry = mock(async () => ({ success: true as const, user: adminUser('user-a') }))
    installElectronApi({ adminLogin: retry })
    await act(async () => { await result.current.handleAdminLogin('user-a', 'pw') })
    expect(retry).toHaveBeenCalledTimes(1)
    expect(retry).toHaveBeenCalledWith('user-a', 'pw')
    expect(result.current.state.step).toBe('admin-login')
    expect(onConfigSaved).toHaveBeenCalledTimes(1)
  })

  it('does not automatically send or verify again after typed phone timeouts', async () => {
    const failure = { success: false as const, errorCode: 'TIMEOUT', message: 'Admin request timed out' }
    const send = mock(async () => failure)
    const verify = mock(async () => failure)
    const challenge = mock(async () => ({ success: true as const, challengeToken: 'issuer-signed-opaque-token' }))
    installElectronApi({ adminSendPhoneAuthCode: send, adminVerifyPhoneAuthCode: verify })
    const { result } = renderAdminLoginHooks({ phoneAuthChallengeProvider: challenge })
    await act(async () => { expect(await result.current.handleAdminSendPhoneCode('13800138000')).toEqual(failure) })
    expect(result.current.state.errorMessage).toBe(i18n.t('onboarding.adminLogin.networkError'))
    expect(send).toHaveBeenCalledTimes(1)
    expect(challenge).toHaveBeenCalledTimes(1)
    expect(verify).not.toHaveBeenCalled()
    await act(async () => { expect(await result.current.handleAdminVerifyPhoneCode('13800138000', '123456')).toBe(false) })
    expect(result.current.state.step).toBe('admin-login')
    expect(result.current.state.loginStatus).toBe('error')
    expect(result.current.state.errorMessage).toBe(i18n.t('onboarding.adminLogin.networkError'))
    expect(send).toHaveBeenCalledTimes(1)
    expect(verify).toHaveBeenCalledTimes(1)
    expect(challenge).toHaveBeenCalledTimes(1)
  })

  it('fires exactly one login RPC for a double submit, then completes once', async () => {
    const deferred = makeDeferred<AdminLoginResult>()
    const adminLogin = mock(() => deferred.promise)
    installElectronApi({ adminLogin })
    const onConfigSaved = mock(() => {})
    const { result } = renderAdminLoginHooks({ onConfigSaved })

    await act(async () => {
      void result.current.handleAdminLogin('user-a', 'pw')
    })
    await act(async () => {
      void result.current.handleAdminLogin('user-a', 'pw')
    })

    expect(adminLogin).toHaveBeenCalledTimes(1)
    expect(result.current.state.loginStatus).toBe('waiting')

    await act(async () => {
      deferred.resolve({ success: true, user: adminUser('user-a') })
      await deferred.promise
    })

    expect(result.current.state.step).toBe('admin-login')
    expect(onConfigSaved).toHaveBeenCalledTimes(1)
  })

  it('drops the receipt of a cancelled password login', async () => {
    const deferred = makeDeferred<AdminLoginResult>()
    const adminLogin = mock(() => deferred.promise)
    installElectronApi({ adminLogin })
    const onDismiss = mock(() => {})
    const onConfigSaved = mock(() => {})
    const onComplete = mock(() => {})
    const { result } = renderAdminLoginHooks({ onDismiss, onConfigSaved, onComplete })

    await act(async () => {
      void result.current.handleAdminLogin('user-a', 'pw')
    })
    act(() => {
      result.current.handleBack()
    })
    expect(onDismiss).toHaveBeenCalledTimes(1)

    await act(async () => {
      deferred.resolve({ success: true, user: adminUser('user-a') })
      await deferred.promise
    })

    expect(result.current.state.step).toBe('admin-login')
    expect(onConfigSaved).not.toHaveBeenCalled()
    expect(onComplete).not.toHaveBeenCalled()
  })

  it('fences the in-flight receipt when back dismisses from the initial step', async () => {
    const deferred = makeDeferred<AdminLoginResult>()
    const adminLogin = mock(() => deferred.promise)
    installElectronApi({ adminLogin })
    const onDismiss = mock(() => {})
    const onConfigSaved = mock(() => {})
    const { result } = renderAdminLoginHooks({
      onDismiss,
      onConfigSaved,
      initialStep: 'admin-login',
    })

    await act(async () => {
      void result.current.handleAdminLogin('user-a', 'pw')
    })
    // state.step === initialStep here: handleBack takes the early-return
    // path, which must fence the intent exactly like the admin-login branch.
    act(() => {
      result.current.handleBack()
    })
    expect(onDismiss).toHaveBeenCalledTimes(1)

    await act(async () => {
      deferred.resolve({ success: true, user: adminUser('user-a') })
      await deferred.promise
    })

    expect(result.current.state.step).toBe('admin-login')
    expect(onConfigSaved).not.toHaveBeenCalled()
  })

  it('late receipt of a cancelled intent cannot overwrite the newer account', async () => {
    const staleReceipt = makeDeferred<AdminLoginResult>()
    let call = 0
    const adminLogin = mock(() => {
      call += 1
      return call === 1
        ? staleReceipt.promise
        : Promise.resolve({ success: true, user: adminUser('user-b') })
    })
    installElectronApi({ adminLogin })
    const onDismiss = mock(() => {})
    const onConfigSaved = mock(() => {})
    const { result } = renderAdminLoginHooks({ onDismiss, onConfigSaved })

    await act(async () => {
      void result.current.handleAdminLogin('user-a', 'pw')
    })
    act(() => {
      result.current.handleBack()
    })
    await act(async () => {
      void result.current.handleAdminLogin('user-b', 'pw2')
    })

    expect(result.current.state.step).toBe('admin-login')
    expect(onConfigSaved).toHaveBeenCalledTimes(1)

    await act(async () => {
      staleReceipt.resolve({ success: true, user: adminUser('user-a') })
      await staleReceipt.promise
    })

    expect(onConfigSaved).toHaveBeenCalledTimes(1)
    expect(result.current.state.step).toBe('admin-login')
  })

  it('fires exactly one verify RPC for a double submit; the repeat resolves false', async () => {
    const deferred = makeDeferred<AdminVerifyPhoneAuthCodeResult>()
    const adminVerifyPhoneAuthCode = mock(() => deferred.promise)
    installElectronApi({ adminVerifyPhoneAuthCode })
    const onConfigSaved = mock(() => {})
    const { result } = renderAdminLoginHooks({ onConfigSaved })

    let firstOutcome: boolean | undefined
    let secondOutcome: boolean | undefined
    await act(async () => {
      void result.current.handleAdminVerifyPhoneCode('138****8000', '123456')
        .then(outcome => { firstOutcome = outcome })
    })
    await act(async () => {
      void result.current.handleAdminVerifyPhoneCode('138****8000', '123456')
        .then(outcome => { secondOutcome = outcome })
    })

    expect(adminVerifyPhoneAuthCode).toHaveBeenCalledTimes(1)
    expect(secondOutcome).toBe(false)

    await act(async () => {
      deferred.resolve({ success: true, user: adminUser('user-a'), isNewUser: false })
      await deferred.promise
    })

    expect(firstOutcome).toBe(true)
    expect(result.current.state.step).toBe('admin-login')
    expect(onConfigSaved).toHaveBeenCalledTimes(1)
  })

  it('drops the receipt of a cancelled phone verification', async () => {
    const deferred = makeDeferred<AdminVerifyPhoneAuthCodeResult>()
    const adminVerifyPhoneAuthCode = mock(() => deferred.promise)
    installElectronApi({ adminVerifyPhoneAuthCode })
    const onDismiss = mock(() => {})
    const onConfigSaved = mock(() => {})
    const { result } = renderAdminLoginHooks({ onDismiss, onConfigSaved })

    await act(async () => {
      void result.current.handleAdminVerifyPhoneCode('138****8000', '123456')
    })
    act(() => {
      result.current.handleBack()
    })

    await act(async () => {
      deferred.resolve({ success: true, user: adminUser('user-a'), isNewUser: false })
      await deferred.promise
    })

    expect(result.current.state.step).toBe('admin-login')
    expect(onConfigSaved).not.toHaveBeenCalled()
  })

  it('fires exactly one send-code RPC for a double submit without re-running the challenge', async () => {
    const deferred = makeDeferred<AdminSendPhoneAuthCodeResult>()
    const adminSendPhoneAuthCode = mock(() => deferred.promise)
    installElectronApi({ adminSendPhoneAuthCode })
    const challengeProvider = mock(async () => ({ success: true as const, challengeToken: 'issuer-signed-opaque-token' }))
    const { result } = renderAdminLoginHooks({ phoneAuthChallengeProvider: challengeProvider })

    let firstResult: AdminSendPhoneAuthCodeResult | undefined
    let secondResult: AdminSendPhoneAuthCodeResult | undefined
    await act(async () => {
      void result.current.handleAdminSendPhoneCode('13800138000')
        .then(sendResult => { firstResult = sendResult })
    })
    await act(async () => {
      void result.current.handleAdminSendPhoneCode('13800138000')
        .then(sendResult => { secondResult = sendResult })
    })

    expect(challengeProvider).toHaveBeenCalledTimes(1)
    expect(adminSendPhoneAuthCode).toHaveBeenCalledTimes(1)
    expect(secondResult).toEqual({ success: false, errorCode: 'duplicate_request' })

    await act(async () => {
      deferred.resolve({ success: true, accepted: true, expiresIn: 300, resendAfter: 60 })
      await deferred.promise
    })

    expect(firstResult).toEqual({ success: true, accepted: true, expiresIn: 300, resendAfter: 60 })
  })
})


describe('R3FIX explicit password cancellation', () => {
  afterEach(() => cleanup())
  it('fences native authentication, blocks resubmit until cancellation settles, and ignores late success', async () => {
    const pending = makeDeferred<AdminLoginResult>()
    const cancelled = makeDeferred<{ success: true }>()
    const adminLogin = mock(() => pending.promise)
    const adminLogout = mock(() => cancelled.promise)
    installElectronApi({ adminLogin, adminLogout })
    const onComplete = mock(() => {})
    const { result } = renderAdminLoginHooks({ onComplete })
    await act(async () => { void result.current.handleAdminLogin('a', 'secret') })
    let cancellation!: Promise<void>
    act(() => { cancellation = result.current.handleAdminCancelLogin() })
    expect(adminLogout).toHaveBeenCalledTimes(1)
    await act(async () => { await result.current.handleAdminLogin('b', 'secret') })
    expect(adminLogin).toHaveBeenCalledTimes(1)
    await act(async () => { cancelled.resolve({ success: true }); await cancellation })
    expect(result.current.state.step).toBe('admin-login')
    expect(result.current.state.loginStatus).toBe('idle')
    await act(async () => { pending.resolve({ success: true, user: adminUser('a') }) })
    expect(onComplete).not.toHaveBeenCalled()
    expect(result.current.state.loginStatus).toBe('idle')
    await act(async () => { await result.current.handleAdminLogin('b', 'secret') })
    expect(adminLogin).toHaveBeenCalledTimes(2)
  })
})

describe('R5FIX-01 cancellation deletion failure', () => {
  afterEach(() => cleanup())
  it('shows a retryable local deletion error and permits an explicit retry', async () => {
    let fail = true
    const adminLogout = mock(async () => fail
      ? { success: false, errorCode: 'LOCAL_CREDENTIAL_DELETE_FAILED' }
      : { success: true })
    installElectronApi({ adminLogout })
    const { result } = renderAdminLoginHooks()
    await act(async () => { await result.current.handleAdminCancelLogin() })
    expect(result.current.state.loginStatus).toBe('error')
    expect(result.current.state.errorMessage).toBe(i18n.t('onboarding.adminLogin.localLogoutFailed'))
    fail = false
    await act(async () => { await result.current.handleAdminCancelLogin() })
    expect(adminLogout).toHaveBeenCalledTimes(2)
    expect(result.current.state.loginStatus).toBe('idle')
  })
})

// ============================================================
// POO-223 (OBS-ERR-01): local failures carry a stable error code;
// the copy is chosen by code and shows it, so the user report and
// the diagnostic log line match. An unrecognized code keeps the
// generic copy but still carries the code.
// ============================================================

describe('POO-223 local error code copy (OBS-ERR-01)', () => {
  const localCodes = [
    ['LOCAL_CREDENTIAL_STORE_UNREADABLE', 'onboarding.adminLogin.credentialStoreUnreadable'],
    ['LOCAL_CREDENTIAL_WRITE_FAILED', 'onboarding.adminLogin.credentialWriteFailed'],
    ['account_transition_pending', 'onboarding.adminLogin.accountTransitionPending'],
    ['SESSION_CHANGED', 'onboarding.adminLogin.sessionChanged'],
  ] as const

  for (const language of ['en', 'zh-Hans']) {
    it(`maps every local code to localized copy that shows the code in ${language}`, async () => {
      await i18n.changeLanguage(language)
      try {
        for (const [errorCode, key] of localCodes) {
          // A local failure is not a server answer: the code wins over any
          // status, and the raw local message never reaches the copy.
          const failure = { errorCode, message: `raw local detail for ${errorCode}`, status: 500 }
          for (const map of [mapAdminLoginError, mapAdminPhoneAuthError]) {
            expect(map(failure)).toBe(i18n.t(key, { code: errorCode }))
            expect(map(failure)).toContain(errorCode)
            expect(map(failure)).not.toContain('raw local detail')
          }
        }
      } finally {
        await i18n.changeLanguage('en')
      }
    })
  }

  it('shows an unrecognized code on the generic copy in both sign-in paths', () => {
    for (const map of [mapAdminLoginError, mapAdminPhoneAuthError]) {
      const copy = map({ errorCode: 'SOME_NEW_CODE', message: 'internal server detail' })
      expect(copy).toBe(i18n.t('onboarding.adminLogin.genericErrorWithCode', { code: 'SOME_NEW_CODE' }))
      expect(copy).toContain('SOME_NEW_CODE')
      expect(copy).not.toContain('internal server detail')
    }
  })

  it('keeps the plain generic copy when no code reached the renderer', () => {
    for (const map of [mapAdminLoginError, mapAdminPhoneAuthError]) {
      for (const failure of [undefined, null, new Error('Safe protocol diagnostic'), { message: 'no code' }, { errorCode: '   ' }]) {
        expect(map(failure)).toBe(i18n.t('onboarding.adminLogin.genericError'))
      }
    }
  })

  describe('hook', () => {
    afterEach(() => {
      cleanup()
      delete (window as unknown as { electronAPI?: unknown }).electronAPI
    })

    it('shows the local-code copy when saving the sign-in on this computer fails', async () => {
      installElectronApi({
        adminLogin: async () => ({ success: false as const, errorCode: 'LOCAL_CREDENTIAL_WRITE_FAILED' }),
      })
      const { result } = renderAdminLoginHooks()
      await act(async () => { await result.current.handleAdminLogin('user-a', 'pw') })
      expect(result.current.state.step).toBe('admin-login')
      expect(result.current.state.loginStatus).toBe('error')
      expect(result.current.state.errorMessage).toBe(
        i18n.t('onboarding.adminLogin.credentialWriteFailed', { code: 'LOCAL_CREDENTIAL_WRITE_FAILED' }),
      )
    })

    it('shows an unrecognized code on the generic copy at the hook level', async () => {
      installElectronApi({
        adminLogin: async () => ({ success: false as const, errorCode: 'SOME_NEW_CODE' }),
      })
      const { result } = renderAdminLoginHooks()
      await act(async () => { await result.current.handleAdminLogin('user-a', 'pw') })
      expect(result.current.state.loginStatus).toBe('error')
      expect(result.current.state.errorMessage).toBe(
        i18n.t('onboarding.adminLogin.genericErrorWithCode', { code: 'SOME_NEW_CODE' }),
      )
    })
  })
})

// ============================================================
// POO-225 credential file self-recovery (OBS-REC-01/02/03)
// ============================================================

describe('POO-225 credential store recovery (OBS-REC-01/02)', () => {
  afterEach(() => {
    cleanup()
    delete (window as unknown as { electronAPI?: unknown }).electronAPI
  })

  it('offers the recovery entry only where the device handles the reset channel', () => {
    const reset = async () => ({ success: true, backups: [] })
    expect(isCredentialStoreRecoveryAvailable(undefined)).toBe(false)
    expect(isCredentialStoreRecoveryAvailable({})).toBe(false)
    expect(isCredentialStoreRecoveryAvailable({ backupAndResetCredentialStore: reset })).toBe(true)
    expect(isCredentialStoreRecoveryAvailable({ backupAndResetCredentialStore: reset, isChannelAvailable: () => true })).toBe(true)
    // Thin client: the remote server does not register the local reset channel.
    expect(isCredentialStoreRecoveryAvailable({ backupAndResetCredentialStore: reset, isChannelAvailable: () => false })).toBe(false)
  })

  it('routes an unreadable-store sign-in failure to the recovery entry instead of a bare error (OBS-REC-01)', () => {
    const base: OnboardingState = {
      step: 'admin-login', loginStatus: 'waiting', credentialStatus: 'idle', completionStatus: 'saving',
      apiSetupMethod: null, isExistingUser: false, credentialStoreNotice: 'reset_done',
    }
    const failure = { success: false as const, errorCode: 'LOCAL_CREDENTIAL_STORE_UNREADABLE', message: 'raw local detail' }

    const recovery = resolveAdminLoginFailureState(base, failure, true)
    expect(recovery.loginStatus).toBe('error')
    expect(recovery.errorMessage).toBeUndefined()
    expect(recovery.credentialStoreNotice).toBeUndefined()
    expect(recovery.credentialStoreRecovery).toEqual({ reason: 'login_failed', code: 'LOCAL_CREDENTIAL_STORE_UNREADABLE' })

    // Without the reset channel the POO-223 copy stays the only explanation.
    const bare = resolveAdminLoginFailureState(base, failure, false)
    expect(bare.credentialStoreRecovery).toBeUndefined()
    expect(bare.errorMessage).toBe(i18n.t('onboarding.adminLogin.credentialStoreUnreadable', { code: 'LOCAL_CREDENTIAL_STORE_UNREADABLE' }))

    // Other failures keep their own copy even where recovery is available.
    const writeFailed = resolveAdminLoginFailureState(base, { errorCode: 'LOCAL_CREDENTIAL_WRITE_FAILED' }, true)
    expect(writeFailed.credentialStoreRecovery).toBeUndefined()
    expect(writeFailed.errorMessage).toBe(i18n.t('onboarding.adminLogin.credentialWriteFailed', { code: 'LOCAL_CREDENTIAL_WRITE_FAILED' }))
  })

  it('words a failed reset by what was kept, never by directory (path-free copy)', () => {
    const code = 'LOCAL_CREDENTIAL_WRITE_FAILED'
    const failed = mapCredentialStoreResetFailure({ errorCode: code, backups: [] })
    expect(failed).toBe(i18n.t('onboarding.adminLogin.credentialStoreResetFailed', { code }))
    expect(failed).toContain(code)

    const kept = mapCredentialStoreResetFailure({
      errorCode: code,
      backups: ['/Users/someone/Library/Application Support/polo/credentials.enc.backup-20261129T093012Z', '/tmp/second.enc.backup-1'],
    })
    expect(kept).toBe(i18n.t('onboarding.adminLogin.credentialStoreResetFailedBackupsKept', {
      names: 'credentials.enc.backup-20261129T093012Z, second.enc.backup-1',
      code,
    }))
    expect(kept).not.toContain('/Users')
    expect(kept).not.toContain('Application Support')

    expect(mapCredentialStoreResetFailure({})).toBe(i18n.t('onboarding.adminLogin.genericError'))
  })

  describe('hook', () => {
    const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })

    function installRecoveryApi(overrides: Record<string, unknown> = {}): void {
      installElectronApi({
        isChannelAvailable: () => true,
        inspectCredentialStore: async () => ({ status: 'ready' }),
        backupAndResetCredentialStore: async () => ({ success: true, backups: [] }),
        ...overrides,
      })
    }

    it('a failed sign-in shows the entry; a confirmed reset rebuilds the store and returns to a clean login page', async () => {
      const backupAndResetCredentialStore = mock(async () => ({ success: true, backups: ['/x/credentials.enc.backup-20261129T093012Z'] }))
      installRecoveryApi({
        adminLogin: async () => ({ success: false as const, errorCode: 'LOCAL_CREDENTIAL_STORE_UNREADABLE' }),
        backupAndResetCredentialStore,
      })
      const { result } = renderAdminLoginHooks()
      await flush()
      // Healthy store at startup: nothing to offer before the sign-in fails.
      expect(result.current.state.credentialStoreRecovery).toBeUndefined()

      await act(async () => { await result.current.handleAdminLogin('user-a', 'pw') })
      expect(result.current.state.loginStatus).toBe('error')
      expect(result.current.state.credentialStoreRecovery).toEqual({ reason: 'login_failed', code: 'LOCAL_CREDENTIAL_STORE_UNREADABLE' })
      expect(result.current.state.errorMessage).toBeUndefined()
      expect(backupAndResetCredentialStore).not.toHaveBeenCalled()

      let outcome: CredentialStoreResetOutcome | undefined
      await act(async () => { outcome = await result.current.handleResetCredentialStore() })
      expect(outcome).toEqual({ ok: true })
      expect(backupAndResetCredentialStore).toHaveBeenCalledTimes(1)
      expect(result.current.state.step).toBe('admin-login')
      expect(result.current.state.loginStatus).toBe('idle')
      expect(result.current.state.credentialStoreRecovery).toBeUndefined()
      expect(result.current.state.errorMessage).toBeUndefined()
      expect(result.current.state.credentialStoreNotice).toBe('reset_done')

      // The next sign-in attempt starts from a clean page.
      installRecoveryApi({
        adminLogin: async () => ({ success: false as const, errorCode: 'invalid_credentials', status: 401 }),
        backupAndResetCredentialStore,
      })
      await act(async () => { await result.current.handleAdminLogin('user-a', 'pw') })
      expect(result.current.state.credentialStoreNotice).toBeUndefined()
      expect(result.current.state.credentialStoreRecovery).toBeUndefined()
    })

    it('the startup store probe offers the same entry without resetting anything by itself (OBS-REC-02)', async () => {
      const backupAndResetCredentialStore = mock(async () => ({ success: true, backups: [] }))
      installRecoveryApi({
        inspectCredentialStore: async () => ({ status: 'unreadable', reason: 'credential store could not be decrypted, parsed or failed schema validation' }),
        backupAndResetCredentialStore,
      })
      const { result } = renderAdminLoginHooks()
      await flush()

      expect(result.current.state.credentialStoreRecovery).toEqual({ reason: 'startup_check' })
      expect(result.current.state.errorMessage).toBeUndefined()
      expect(result.current.state.loginStatus).toBe('idle')
      expect(backupAndResetCredentialStore).not.toHaveBeenCalled()
    })

    it('skips the probe and the entry on a thin client, whose credential file lives on another machine', async () => {
      const inspectCredentialStore = mock(async () => ({ status: 'unreadable' as const, reason: 'remote' }))
      installRecoveryApi({
        isChannelAvailable: () => false,
        inspectCredentialStore,
        adminLogin: async () => ({ success: false as const, errorCode: 'LOCAL_CREDENTIAL_STORE_UNREADABLE' }),
      })
      const { result } = renderAdminLoginHooks()
      await flush()
      expect(inspectCredentialStore).not.toHaveBeenCalled()
      expect(result.current.state.credentialStoreRecovery).toBeUndefined()

      await act(async () => { await result.current.handleAdminLogin('user-a', 'pw') })
      expect(result.current.state.credentialStoreRecovery).toBeUndefined()
      expect(result.current.state.errorMessage).toBe(i18n.t('onboarding.adminLogin.credentialStoreUnreadable', { code: 'LOCAL_CREDENTIAL_STORE_UNREADABLE' }))
    })

    it('keeps the entry and reports the code when the reset changes nothing', async () => {
      installRecoveryApi({
        inspectCredentialStore: async () => ({ status: 'unreadable' as const, reason: 'x' }),
        backupAndResetCredentialStore: async () => ({ success: false, errorCode: 'LOCAL_CREDENTIAL_WRITE_FAILED', backups: [] }),
      })
      const { result } = renderAdminLoginHooks()
      await flush()

      let outcome: CredentialStoreResetOutcome | undefined
      await act(async () => { outcome = await result.current.handleResetCredentialStore() })
      expect(outcome).toEqual({
        ok: false,
        message: i18n.t('onboarding.adminLogin.credentialStoreResetFailed', { code: 'LOCAL_CREDENTIAL_WRITE_FAILED' }),
      })
      expect(result.current.state.step).toBe('admin-login')
      expect(result.current.state.credentialStoreRecovery).toEqual({ reason: 'startup_check' })
      expect(result.current.state.credentialStoreNotice).toBeUndefined()
    })

    it('maps a transport rejection to the generic copy instead of a raw error', async () => {
      installRecoveryApi({
        backupAndResetCredentialStore: async () => { throw new Error('Safe protocol diagnostic') },
      })
      const { result } = renderAdminLoginHooks()
      await flush()

      let outcome: CredentialStoreResetOutcome | undefined
      await act(async () => { outcome = await result.current.handleResetCredentialStore() })
      expect(outcome).toEqual({ ok: false, message: i18n.t('onboarding.adminLogin.genericError') })
    })
  })
})

// ============================================================
// POO-338: the browser-login flow — error copy mapping and the
// poll loop's terminal outcomes, transient tolerance and fencing.
// ============================================================

describe('POO-338 browser login error copy', () => {
  it('maps the deployment switch and rate limit to their own copy', () => {
    expect(mapAdminBrowserLoginError({ errorCode: 'browser_login_disabled' })).toBe(
      i18n.t('onboarding.adminLogin.browserLogin.disabled'))
    expect(mapAdminBrowserLoginError({ errorCode: 'rate_limited', status: 429 })).toBe(
      i18n.t('onboarding.adminLogin.browserLogin.rateLimited'))
  })

  it('maps the terminal poll outcomes and transport failures', () => {
    expect(mapAdminBrowserLoginError({ errorCode: 'flow_denied' })).toBe(
      i18n.t('onboarding.adminLogin.browserLogin.denied'))
    expect(mapAdminBrowserLoginError({ errorCode: 'flow_expired' })).toBe(
      i18n.t('onboarding.adminLogin.browserLogin.expired'))
    expect(mapAdminBrowserLoginError({ errorCode: 'flow_invalid', status: 403 })).toBe(
      i18n.t('onboarding.adminLogin.browserLogin.expired'))
    expect(mapAdminBrowserLoginError({ errorCode: 'account_disabled' })).toBe(
      i18n.t('onboarding.adminLogin.accountDisabled'))
    for (const errorCode of ['NETWORK_ERROR', 'TIMEOUT']) {
      expect(mapAdminBrowserLoginError({ errorCode })).toBe(i18n.t('onboarding.adminLogin.networkError'))
    }
    expect(mapAdminBrowserLoginError({ errorCode: 'SERVER_ERROR', message: 'upstream stack', status: 503 })).toBe(
      i18n.t('onboarding.adminLogin.browserLogin.unavailable'))
  })

  it('keeps the raw server message out of every copy', () => {
    for (const errorCode of ['browser_login_disabled', 'rate_limited', 'flow_denied', 'flow_expired']) {
      const copy = mapAdminBrowserLoginError({ errorCode, message: 'raw server detail' })
      expect(copy).not.toContain('raw server detail')
    }
    expect(mapAdminBrowserLoginError({ errorCode: 'SOME_NEW_CODE', message: 'raw server detail' })).toBe(
      i18n.t('onboarding.adminLogin.genericErrorWithCode', { code: 'SOME_NEW_CODE' }))
    // No code at all: the plain generic copy, never the server message.
    expect(mapAdminBrowserLoginError({ message: 'raw server detail' })).toBe(
      i18n.t('onboarding.adminLogin.genericError'))
  })
})

describe('POO-338 browser login poll loop (hook)', () => {
  afterEach(() => {
    cleanup()
    delete (window as unknown as { electronAPI?: unknown }).electronAPI
  })

  const FLOW = {
    flowId: 'flow_'.padEnd(43, 'a'),
    pollToken: 'poll_'.padEnd(43, 'b'),
    authorizeUrl: 'https://admin.example.com/authorize?flow=f',
    pollIntervalMs: 1000,
    expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
  }

  function desktopFlowApi(poll: () => Promise<unknown>, overrides: Record<string, unknown> = {}): void {
    installElectronApi({
      openUrl: mock(async () => {}),
      adminDesktopLoginInit: async () => ({ success: true as const, ...FLOW }),
      adminDesktopLoginPoll: poll,
      ...overrides,
    })
  }

  it('completes once through the shared chain when the browser side approves', async () => {
    let pollCount = 0
    const openUrl = mock(async () => {})
    desktopFlowApi(async () => {
      pollCount += 1
      return pollCount === 1 ? { success: true as const, status: 'pending' } : {
        success: true as const, status: 'ready', user: adminUser('user-browser'),
      }
    }, { openUrl })
    const onAdminAuthenticated = mock((_intent: { accountId: string }) => {})
    const { result } = renderAdminLoginHooks({ onAdminAuthenticated })

    await act(async () => { await result.current.handleAdminBrowserLogin() })

    expect(openUrl).toHaveBeenCalledWith(FLOW.authorizeUrl)
    expect(result.current.state.browserLoginUrl).toBe(FLOW.authorizeUrl)
    expect(onAdminAuthenticated).toHaveBeenCalledTimes(1)
    expect(onAdminAuthenticated.mock.calls[0]![0].accountId).toBe('user-browser')
    expect(result.current.state.loginStatus).toBe('success')
    expect(result.current.state.errorMessage).toBeUndefined()
    // A second start never fires a second flow: single-flight + completed fence.
    await act(async () => { await result.current.handleAdminBrowserLogin() })
    expect(onAdminAuthenticated).toHaveBeenCalledTimes(1)
  })

  it('ends the wait with the denied copy when the browser side refuses', async () => {
    let pollCount = 0
    desktopFlowApi(async () => {
      pollCount += 1
      return pollCount === 1 ? { success: true as const, status: 'pending' } : { success: true as const, status: 'denied' }
    })
    const { result } = renderAdminLoginHooks()

    await act(async () => { await result.current.handleAdminBrowserLogin() })

    expect(result.current.state.loginStatus).toBe('error')
    expect(result.current.state.errorMessage).toBe(i18n.t('onboarding.adminLogin.browserLogin.denied'))
  })

  it('ends the wait with the expired copy when the flow times out', async () => {
    desktopFlowApi(async () => ({ success: true as const, status: 'expired' }))
    const { result } = renderAdminLoginHooks()

    await act(async () => { await result.current.handleAdminBrowserLogin() })

    expect(result.current.state.loginStatus).toBe('error')
    expect(result.current.state.errorMessage).toBe(i18n.t('onboarding.adminLogin.browserLogin.expired'))
  })

  it('stops before polling when the deployment disabled the flow server-side', async () => {
    const poll = mock(async () => ({ success: true as const, status: 'pending' }))
    const openUrl = mock(async () => {})
    desktopFlowApi(poll, {
      openUrl,
      adminDesktopLoginInit: async () => ({ success: false as const, errorCode: 'browser_login_disabled' as const }),
    })
    const { result } = renderAdminLoginHooks()

    await act(async () => { await result.current.handleAdminBrowserLogin() })

    expect(openUrl).not.toHaveBeenCalled()
    expect(poll).not.toHaveBeenCalled()
    expect(result.current.state.loginStatus).toBe('error')
    expect(result.current.state.errorMessage).toBe(i18n.t('onboarding.adminLogin.browserLogin.disabled'))
  })

  it('tolerates transient poll failures and still lands the ready receipt', async () => {
    let pollCount = 0
    desktopFlowApi(async () => {
      pollCount += 1
      if (pollCount <= 2) throw new Error('network blip')
      return { success: true as const, status: 'ready', user: adminUser('user-browser') }
    })
    const onAdminAuthenticated = mock(() => {})
    const { result } = renderAdminLoginHooks({ onAdminAuthenticated })

    await act(async () => { await result.current.handleAdminBrowserLogin() })

    expect(pollCount).toBe(3)
    expect(onAdminAuthenticated).toHaveBeenCalledTimes(1)
    expect(result.current.state.errorMessage).toBeUndefined()
  })

  // Real 1s poll cadence × the failure budget — needs more than bun's 5s
  // default. A timeout here would poison the shared Happy-DOM process for the
  // tests after it, so the generous limit is load-bearing.
  it('gives up after the transient budget is spent instead of spinning forever', async () => {
    let pollCount = 0
    desktopFlowApi(async () => {
      pollCount += 1
      throw new Error('network blip')
    })
    const onAdminAuthenticated = mock(() => {})
    const { result } = renderAdminLoginHooks({ onAdminAuthenticated })

    await act(async () => { await result.current.handleAdminBrowserLogin() })

    expect(pollCount).toBe(MAX_BROWSER_LOGIN_POLL_FAILURES + 1)
    expect(onAdminAuthenticated).not.toHaveBeenCalled()
    expect(result.current.state.loginStatus).toBe('error')
    expect(result.current.state.errorMessage).toBe(i18n.t('onboarding.adminLogin.networkError'))
  }, 20_000)

  it('drops the ready receipt once the intent is cancelled mid-wait', async () => {
    let pollCount = 0
    let releasePoll: (() => void) | undefined
    const firstPollArrived = makeDeferred<void>()
    desktopFlowApi(async () => {
      pollCount += 1
      if (pollCount === 1) {
        firstPollArrived.resolve()
        await new Promise<void>(resolvePromise => { releasePoll = resolvePromise })
        return { success: true as const, status: 'pending' }
      }
      return { success: true as const, status: 'ready', user: adminUser('user-browser') }
    })
    const onAdminAuthenticated = mock(() => {})
    const { result } = renderAdminLoginHooks({ onAdminAuthenticated })

    let running!: Promise<void>
    await act(async () => {
      running = result.current.handleAdminBrowserLogin()
    })
    await act(async () => { await firstPollArrived.promise })
    act(() => { result.current.handleAdminRelogin() })
    expect(result.current.state.browserLoginUrl).toBeUndefined()
    await act(async () => { releasePoll?.(); await running })

    expect(onAdminAuthenticated).not.toHaveBeenCalled()
    expect(result.current.state.loginStatus).toBe('idle')
    expect(result.current.state.step).toBe('admin-login')
    // The loop stopped at its next tick: exactly one poll fired before cancel.
    expect(pollCount).toBe(1)
  })

  it('clears the flow state on relogin so the next start re-reads the config', () => {
    const next = resolveAdminReloginState(adminState({
      step: 'admin-kicked',
      phoneAuthEnabled: true,
      browserLoginEnabled: true,
      browserLoginUrl: FLOW.authorizeUrl,
    }))
    expect(next.browserLoginEnabled).toBeUndefined()
    expect(next.browserLoginUrl).toBeUndefined()
    expect(next.phoneAuthEnabled).toBeUndefined()
  })
})
