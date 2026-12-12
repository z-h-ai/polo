/**
 * useOnboarding Hook
 *
 * Manages the state machine for the onboarding wizard.
 * Flow:
 * 1. Welcome
 * 2. Git Bash (Windows only, if not found)
 * 3. Complete (local configuration); admin authentication hands off to App initialization.
 */
import { useState, useCallback, useEffect, useRef } from 'react'
import type { AdminAuthCompletionIntent } from './useAdminAuthCompletion'
import { i18n } from '@polo-ai/shared/i18n'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type {
  CredentialStoreResetOutcome,
  OnboardingState,
  OnboardingStep,
  ApiSetupMethod,
} from '@/components/onboarding'
import type { ProviderChoice } from '@/components/onboarding/ProviderSelectStep'
import type { LocalModelSubmitData } from '@/components/onboarding/LocalModelStep'
import type { ApiKeySubmitData } from '@/components/apisetup'
import type { CustomEndpointConfig } from '@config/llm-connections'
import type {
  AdminPhoneAuthChallengeResult,
  AdminSendPhoneAuthCodeResult,
  ElectronAPI,
  LlmConnectionSetup,
  SetupNeeds,
} from '../../shared/types'

interface UseOnboardingOptions {
  /** Called when onboarding is complete */
  onComplete: () => void
  /** Auth success enters App initialization without the generic configuration checkpoint. */
  onAdminAuthenticated?: (intent: AdminAuthCompletionIntent) => void
  /** Initial setup needs from auth state check */
  initialSetupNeeds?: SetupNeeds
  /** Start the wizard at a specific step (default: 'welcome') */
  initialStep?: OnboardingStep
  /** Pre-select an API setup method (useful when editing an existing connection) */
  initialApiSetupMethod?: ApiSetupMethod
  /** Called when user goes back from the initial step (dismisses the wizard) */
  onDismiss?: () => void
  /** Called immediately after config is saved to disk (before wizard closes).
   *  Use this to propagate billing/model changes to the UI without waiting for onComplete. */
  onConfigSaved?: () => void
  /** Slug of existing connection being edited (null = creating new) */
  editingSlug?: string | null
  /** Set of slugs already in use (for generating unique slugs when creating new) */
  existingSlugs?: Set<string>
  /**
   * Returns an opaque token or the configured challenge's structured failure.
   * Electron intentionally has no fallback token: without a real issuer, phone
   * authentication is reported as unavailable and password login remains usable.
   */
  phoneAuthChallengeProvider?: () => Promise<AdminPhoneAuthChallengeResult>
}

interface UseOnboardingReturn {
  // State
  state: OnboardingState

  // Wizard actions
  handleContinue: () => void
  handleBack: () => void

  // Provider select (new flow)
  handleSelectProvider: (choice: ProviderChoice) => void

  // API Setup (legacy — kept for direct edit)
  handleSelectApiSetupMethod: (method: ApiSetupMethod) => void

  // Credentials
  handleSubmitCredential: (data: ApiKeySubmitData) => void
  handleAdminLogin: (identifier: string, password: string) => void
  handleAdminCancelLogin: () => Promise<void>
  handleAdminSendPhoneCode: (phone: string) => Promise<AdminSendPhoneAuthCodeResult>
  handleAdminVerifyPhoneCode: (phone: string, code: string) => Promise<boolean>
  /** POO-338: mints the browser-login flow, opens the browser, polls until ready. */
  handleAdminBrowserLogin: () => Promise<void>
  handleAdminRelogin: (loginMessage?: string) => void
  showAdminKicked: () => void
  /** POO-225: runs the confirmed backup-and-reset of the local credential store. */
  handleResetCredentialStore: () => Promise<CredentialStoreResetOutcome>

  // Local model
  handleSubmitLocalModel: (data: LocalModelSubmitData) => void
  handleStartOAuth: (methodOverride?: ApiSetupMethod, connectionSlugOverride?: string) => void

  // Claude OAuth (two-step flow)
  isWaitingForCode: boolean
  handleSubmitAuthCode: (code: string) => void
  handleCancelOAuth: () => void

  // Copilot device code (displayed during device flow)
  copilotDeviceCode?: { userCode: string; verificationUri: string }

  // Git Bash (Windows)
  handleBrowseGitBash: () => Promise<string | null>
  handleUseGitBashPath: (path: string) => void
  handleRecheckGitBash: () => void
  handleClearError: () => void

  // Skip setup ("Setup later")
  handleSkipSetup: () => void

  // Completion
  handleFinish: () => void
  handleCancel: () => void

  // Direct edit (skip method selection, jump to credentials)
  jumpToCredentials: (method: ApiSetupMethod) => void

  // Reset
  reset: () => void
}

// Base slug for each setup method (used as template key in ipc.ts)
export const BASE_SLUG_FOR_METHOD: Record<ApiSetupMethod, string> = {
  anthropic_api_key: 'anthropic-api',
  claude_oauth: 'claude-max',
  pi_chatgpt_oauth: 'chatgpt-plus',
  pi_copilot_oauth: 'github-copilot',
  pi_api_key: 'pi-api-key',
}

export function resolveInitialStep(initialSetupNeeds: SetupNeeds | undefined, fallback: OnboardingStep): OnboardingStep {
  if (initialSetupNeeds?.needsAdminLogin) {
    return 'admin-login'
  }
  return fallback
}

export function mapAdminLoginError(error: unknown): string {
  const errorLike = error as { errorCode?: string; message?: string; status?: number } | undefined
  if (errorLike?.errorCode === 'LOCAL_CREDENTIAL_DELETE_FAILED') {
    return i18n.t('onboarding.adminLogin.localLogoutFailed')
  }
  // POO-223 (OBS-ERR-01): local failures carry a stable code; the copy is
  // chosen by code and shows it, so the user report and the diagnostic log
  // line match.
  switch (errorLike?.errorCode) {
    case 'LOCAL_CREDENTIAL_STORE_UNREADABLE':
      return i18n.t('onboarding.adminLogin.credentialStoreUnreadable', { code: errorLike.errorCode })
    case 'LOCAL_CREDENTIAL_WRITE_FAILED':
      return i18n.t('onboarding.adminLogin.credentialWriteFailed', { code: errorLike.errorCode })
    case 'account_transition_pending':
      return i18n.t('onboarding.adminLogin.accountTransitionPending', { code: errorLike.errorCode })
    case 'SESSION_CHANGED':
      return i18n.t('onboarding.adminLogin.sessionChanged', { code: errorLike.errorCode })
  }
  if (typeof errorLike?.status === 'number' && errorLike.status >= 500) {
    return i18n.t('onboarding.adminLogin.genericError')
  }
  // Business-coded denials are recognized BEFORE the bare-401 fallback: the
  // real chain reports wrong-password logins as
  // { errorCode: 'invalid_credentials', status: 401 } (the server login route
  // answers 401 and AdminClient.createError keeps the status), so the bare
  // status check must never shadow a known business code.
  //
  // Suspended/removed memberships and unavailable organizations are access
  // denials, not transient failures: the server refused the account itself
  // (all three are siblings in admin/authorization-failure.ts). Mapped to the
  // existing "account disabled" copy so the login target keeps a stable,
  // localized message instead of a raw server string.
  if (
    errorLike?.errorCode === 'MEMBERSHIP_SUSPENDED'
    || errorLike?.errorCode === 'membership_suspended'
    || errorLike?.errorCode === 'MEMBERSHIP_REMOVED'
    || errorLike?.errorCode === 'membership_removed'
    || errorLike?.errorCode === 'ORGANIZATION_UNAVAILABLE'
    || errorLike?.errorCode === 'organization_unavailable'
  ) {
    return i18n.t('onboarding.adminLogin.accountDisabled')
  }
  if (errorLike?.errorCode === 'INVALID_CREDENTIALS' || errorLike?.errorCode === 'invalid_credentials') {
    return i18n.t('onboarding.adminLogin.invalidCredentials')
  }
  if (errorLike?.errorCode === 'ACCOUNT_DISABLED' || errorLike?.errorCode === 'account_disabled') {
    return i18n.t('onboarding.adminLogin.accountDisabled')
  }
  // POO-314: an idle-expired login gets its own「登录已过期」copy instead of
  // the generic failure text — the session ended by design, not by breakage,
  // so the message tells the user signing in again is all it takes.
  if (errorLike?.errorCode === 'TOKEN_EXPIRED' || errorLike?.errorCode === 'token_expired') {
    return i18n.t('onboarding.adminLogin.sessionExpired')
  }
  // Revoked/invalid sessions and bare 401s (no recognized business code
  // reached this point): the server rejected the authentication, so no local
  // session may be established. Stable localized copy; the server message is
  // never surfaced. (TOKEN_REVOKED itself routes to the kicked screen at the
  // App level; this copy covers the login-attempt error path.)
  if (
    errorLike?.errorCode === 'UNAUTHORIZED'
    || errorLike?.errorCode === 'unauthorized'
    || errorLike?.errorCode === 'TOKEN_REVOKED'
    || errorLike?.errorCode === 'token_revoked'
    || errorLike?.errorCode === 'INVALID_TOKEN'
    || errorLike?.errorCode === 'invalid_token'
    || (typeof errorLike?.status === 'number' && errorLike.status === 401)
  ) {
    return i18n.t('onboarding.adminLogin.genericError')
  }
  if (errorLike?.errorCode === 'NETWORK_ERROR' || errorLike?.errorCode === 'TIMEOUT') {
    return i18n.t('onboarding.adminLogin.networkError')
  }
  const message = error instanceof Error ? error.message : errorLike?.message
  if (message && /network|fetch|failed to reach|connection/i.test(message)) {
    return i18n.t('onboarding.adminLogin.networkError')
  }

  // Protocol messages remain diagnostics; customer copy follows this locale.
  // An unrecognized code still surfaces so it can be matched against the log.
  return fallbackWithCode('onboarding.adminLogin.genericErrorWithCode', errorLike?.errorCode)
}

/** Fallback copy that carries the error code when one reached the renderer. */
function fallbackWithCode(key: 'onboarding.adminLogin.genericErrorWithCode', errorCode: string | undefined): string {
  const code = typeof errorCode === 'string' ? errorCode.trim() : ''
  if (!code) return i18n.t('onboarding.adminLogin.genericError')
  return i18n.t(key, { code })
}

export function mapAdminPhoneAuthError(error: unknown): string {
  const errorLike = error as {
    errorCode?: string
    message?: string
    retryAfter?: number
    status?: number
  } | undefined

  // POO-223 (OBS-ERR-01): local codes are decided before any HTTP status —
  // a local failure is not a server answer, so the 5xx copy must not shadow it.
  switch (errorLike?.errorCode) {
    case 'LOCAL_CREDENTIAL_STORE_UNREADABLE':
      return i18n.t('onboarding.adminLogin.credentialStoreUnreadable', { code: errorLike.errorCode })
    case 'LOCAL_CREDENTIAL_WRITE_FAILED':
      return i18n.t('onboarding.adminLogin.credentialWriteFailed', { code: errorLike.errorCode })
    case 'account_transition_pending':
      return i18n.t('onboarding.adminLogin.accountTransitionPending', { code: errorLike.errorCode })
    case 'SESSION_CHANGED':
      return i18n.t('onboarding.adminLogin.sessionChanged', { code: errorLike.errorCode })
  }

  if (typeof errorLike?.status === 'number' && errorLike.status >= 500) {
    return i18n.t('onboarding.adminLogin.phoneAuthUnavailable')
  }

  switch (errorLike?.errorCode) {
    case 'invalid_phone':
      return i18n.t('onboarding.adminLogin.invalidPhone')
    case 'verification_code_invalid':
      return i18n.t('onboarding.adminLogin.verificationCodeInvalid')
    case 'verification_code_expired':
      return i18n.t('onboarding.adminLogin.verificationCodeExpired')
    case 'verification_attempts_exceeded':
      return i18n.t('onboarding.adminLogin.verificationAttemptsExceeded')
    case 'sms_rate_limited':
      return i18n.t('onboarding.adminLogin.smsRateLimited', {
        count: Math.max(1, Math.ceil(errorLike.retryAfter ?? 60)),
      })
    case 'invalid_credentials':
      return i18n.t('onboarding.adminLogin.challengeFailed')
    case 'phone_auth_disabled':
      return i18n.t('onboarding.adminLogin.phoneAuthDisabled')
    case 'phone_not_registered':
      return i18n.t('onboarding.adminLogin.phoneNotRegistered')
    case 'sms_send_failed':
    case 'phone_auth_configuration_error':
      return i18n.t('onboarding.adminLogin.phoneAuthUnavailable')
    // POO-151: an in-app challenge that failed, timed out or was closed by
    // the user is retryable — same copy as a rejected challenge.
    case 'phone_auth_challenge_failed':
    case 'phone_auth_challenge_cancelled':
      return i18n.t('onboarding.adminLogin.challengeFailed')
    case 'NETWORK_ERROR':
    case 'TIMEOUT':
      return i18n.t('onboarding.adminLogin.networkError')
  }

  if (
    error instanceof Error && /network|fetch|failed to reach|connection/i.test(error.message)
  ) {
    return i18n.t('onboarding.adminLogin.networkError')
  }

  // POO-223: same rule as the password path — an unrecognized code falls back
  // to the generic text carrying the code.
  return fallbackWithCode('onboarding.adminLogin.genericErrorWithCode', errorLike?.errorCode)
}

export function resolvePhoneAuthAvailability(
  serverEnabled: boolean,
  challengeProvider: UseOnboardingOptions['phoneAuthChallengeProvider'],
  discoveryAvailable: boolean,
): boolean {
  return (
    serverEnabled
    && discoveryAvailable
    && typeof challengeProvider === 'function'
  )
}

/**
 * POO-338: copy for the browser-login flow's own wire codes plus the two
 * terminal poll outcomes. `denied` means the browser side refused the request
 * (or the account is disabled there); `expired`/`flow_invalid` mean the flow
 * is over and must be started again. Both leave the login card usable.
 */
export function mapAdminBrowserLoginError(error: unknown): string {
  const errorLike = error as {
    errorCode?: string
    message?: string
    status?: number
  } | undefined

  switch (errorLike?.errorCode) {
    case 'browser_login_disabled':
      return i18n.t('onboarding.adminLogin.browserLogin.disabled')
    case 'rate_limited':
      return i18n.t('onboarding.adminLogin.browserLogin.rateLimited')
    case 'account_disabled':
      return i18n.t('onboarding.adminLogin.accountDisabled')
    case 'flow_denied':
      return i18n.t('onboarding.adminLogin.browserLogin.denied')
    case 'flow_expired':
    case 'flow_invalid':
      return i18n.t('onboarding.adminLogin.browserLogin.expired')
    case 'NETWORK_ERROR':
    case 'TIMEOUT':
      return i18n.t('onboarding.adminLogin.networkError')
  }

  if (typeof errorLike?.status === 'number' && errorLike.status >= 500) {
    return i18n.t('onboarding.adminLogin.browserLogin.unavailable')
  }
  if (
    error instanceof Error && /network|fetch|failed to reach|connection/i.test(error.message)
  ) {
    return i18n.t('onboarding.adminLogin.networkError')
  }
  return fallbackWithCode('onboarding.adminLogin.genericErrorWithCode', errorLike?.errorCode)
}

/**
 * POO-338: the poll loop's resilience budget. Transient failures (a network
 * blip, a 5xx, a busy local server) are retried; past this many in a row the
 * wait is abandoned with an error instead of spinning silently forever.
 */
export const MAX_BROWSER_LOGIN_POLL_FAILURES = 5

/** Grace past `expiresAt` before the client-side expiry backstop fires. */
const BROWSER_LOGIN_EXPIRY_GRACE_MS = 5_000

/** Poll cadence floor: never hammer the server faster than once a second. */
const MIN_BROWSER_LOGIN_POLL_INTERVAL_MS = 1_000

export async function sendPhoneAuthCodeWithChallenge(
  phone: string,
  challengeProvider: UseOnboardingOptions['phoneAuthChallengeProvider'],
  send: (phone: string, challengeToken: string) => Promise<AdminSendPhoneAuthCodeResult>,
): Promise<AdminSendPhoneAuthCodeResult> {
  if (!challengeProvider) {
    return { success: false, errorCode: 'phone_auth_configuration_error' }
  }

  let challenge: AdminPhoneAuthChallengeResult
  try {
    challenge = await challengeProvider()
  } catch {
    return { success: false, errorCode: 'phone_auth_challenge_failed' }
  }
  if (!challenge.success) return challenge
  if (!challenge.challengeToken.trim()) {
    return { success: false, errorCode: 'phone_auth_challenge_failed' }
  }

  try {
    return await send(phone, challenge.challengeToken)
  } catch {
    return { success: false, errorCode: 'phone_auth_configuration_error' }
  }
}

export function resolveAdminLoginSuccessState(state: OnboardingState): OnboardingState {
  return {
    ...state,
    loginStatus: 'success',
    completionStatus: 'saving',
    errorMessage: undefined,
    step: 'admin-login',
  }
}

/**
 * Epoch fence for the login session owner (P70-AUTH-03).
 *
 * One gate instance lives for the lifetime of the hook. `begin()` captures the
 * current epoch for an in-flight auth request; `cancel()` invalidates every
 * previously captured epoch (dismiss / relogin / kicked / reset). A late async
 * receipt whose epoch is no longer current must be dropped — it belongs to a
 * cancelled intent and must never overwrite newer state or a newer account.
 */
export interface AuthRequestGate {
  /** Capture the current epoch for a request about to go in-flight. */
  begin(): number
  /** Invalidate all in-flight epochs captured so far (cancellation/supersede). */
  cancel(): void
  /** True when the captured epoch is still the live login intent. */
  isCurrent(epoch: number): boolean
}

export function createAuthRequestGate(): AuthRequestGate {
  let epoch = 0
  return {
    begin: () => epoch,
    cancel: () => {
      epoch += 1
    },
    isCurrent: (captured: number) => captured === epoch,
  }
}

type CredentialStoreRecoveryApi = Partial<Pick<ElectronAPI, 'backupAndResetCredentialStore' | 'isChannelAvailable'>>

/**
 * POO-225: the login step can offer backup-and-reset only where this device's
 * own server handles the reset channel. A thin client routes everything to a
 * remote workspace server, which does not register it (whose store is also not
 * this device's file, so neither the probe nor the reset applies there).
 */
export function isCredentialStoreRecoveryAvailable(
  api: CredentialStoreRecoveryApi | undefined = window.electronAPI,
): boolean {
  if (typeof api?.backupAndResetCredentialStore !== 'function') return false
  return typeof api.isChannelAvailable === 'function'
    ? api.isChannelAvailable(RPC_CHANNELS.credentials.BACKUP_AND_RESET)
    : true
}

export function isCredentialStoreUnreadableError(error: unknown): boolean {
  return (error as { errorCode?: unknown } | null)?.errorCode === 'LOCAL_CREDENTIAL_STORE_UNREADABLE'
}

/**
 * POO-225: copy for a reset that changed nothing (or, in the double-fault
 * case, kept the original as a backup). Backup paths are reduced to file
 * names: the copy never carries a directory or any other identifier.
 */
export function mapCredentialStoreResetFailure(result: { errorCode?: string; backups?: readonly string[] }): string {
  const names = (result.backups ?? [])
    .map(path => path.split(/[\\/]/).pop() ?? path)
    .filter(Boolean)
  if (names.length > 0) {
    return i18n.t('onboarding.adminLogin.credentialStoreResetFailedBackupsKept', {
      names: names.join(', '),
      code: result.errorCode ?? 'LOCAL_CREDENTIAL_WRITE_FAILED',
    })
  }
  if (result.errorCode) {
    return i18n.t('onboarding.adminLogin.credentialStoreResetFailed', { code: result.errorCode })
  }
  return i18n.t('onboarding.adminLogin.genericError')
}

export function resolveAdminLoginFailureState(
  state: OnboardingState,
  error: unknown,
  recoveryAvailable = isCredentialStoreRecoveryAvailable(),
): OnboardingState {
  if (recoveryAvailable && isCredentialStoreUnreadableError(error)) {
    // POO-225 (OBS-REC-01): the sign-in hit a credential file that exists but
    // cannot be read or decrypted. The login step explains why and offers
    // backup-and-reset instead of a bare error line.
    return {
      ...state,
      loginStatus: 'error',
      errorMessage: undefined,
      credentialStoreNotice: undefined,
      credentialStoreRecovery: { reason: 'login_failed', code: 'LOCAL_CREDENTIAL_STORE_UNREADABLE' },
    }
  }
  return {
    ...state,
    loginStatus: 'error',
    errorMessage: mapAdminLoginError(error),
  }
}

export function resolveAdminReloginState(state: OnboardingState, loginMessage?: string): OnboardingState {
  return {
    ...state,
    step: 'admin-login',
    loginStatus: 'idle',
    phoneAuthEnabled: undefined,
    browserLoginEnabled: undefined,
    browserLoginUrl: undefined,
    // POO-314 review F1: a relogin entered with a message (the idle-expired
    // session flow passes the localized sessionExpired copy) shows it on the
    // login step; every other entry stays blank as before.
    errorMessage: loginMessage,
  }
}

export function resolveAdminKickedState(state: OnboardingState): OnboardingState {
  return {
    ...state,
    step: 'admin-kicked',
    loginStatus: 'idle',
    errorMessage: undefined,
  }
}

/**
 * Generate a unique slug for a new connection.
 * If the base slug is taken, appends -2, -3, etc.
 * When editingSlug is provided, reuses that slug (editing existing connection).
 */
export function resolveSlugForMethod(
  method: ApiSetupMethod,
  editingSlug: string | null,
  existingSlugs: Set<string>,
): string {
  // Editing an existing connection — reuse its slug
  if (editingSlug) return editingSlug

  const base = BASE_SLUG_FOR_METHOD[method]
  if (!existingSlugs.has(base)) return base

  let i = 2
  while (existingSlugs.has(`${base}-${i}`)) i++
  return `${base}-${i}`
}

// Map ApiSetupMethod to LlmConnectionSetup for the new unified connection system
function isLoopbackEndpoint(baseUrl?: string): boolean {
  if (!baseUrl?.trim()) return false
  try {
    const hostname = new URL(baseUrl.trim()).hostname
    const normalizedHostname = hostname.startsWith('[') && hostname.endsWith(']')
      ? hostname.slice(1, -1)
      : hostname
    return normalizedHostname === 'localhost' || normalizedHostname === '127.0.0.1' || normalizedHostname === '::1'
  } catch {
    return false
  }
}

export function apiSetupMethodToConnectionSetup(
  method: ApiSetupMethod,
  options: {
    credential?: string
    baseUrl?: string
    connectionDefaultModel?: string
    models?: string[]
    piAuthProvider?: string
    modelSelectionMode?: 'automaticallySyncedFromProvider' | 'userDefined3Tier'
    customEndpoint?: CustomEndpointConfig
    iamCredentials?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
    awsRegion?: string
    bedrockAuthMethod?: 'iam_credentials' | 'environment'
  },
  editingSlug: string | null,
  existingSlugs: Set<string>,
): LlmConnectionSetup {
  const slug = resolveSlugForMethod(method, editingSlug, existingSlugs)

  switch (method) {
    case 'anthropic_api_key':
      return {
        slug,
        credential: options.credential,
        baseUrl: options.baseUrl,
        defaultModel: options.connectionDefaultModel,
        models: options.models,
        customEndpoint: options.customEndpoint,
      }
    case 'claude_oauth':
      return {
        slug,
        credential: options.credential,
      }
    case 'pi_chatgpt_oauth':
    case 'pi_copilot_oauth':
      return {
        slug,
        credential: options.credential,
      }
    case 'pi_api_key':
      return {
        slug,
        credential: options.credential,
        baseUrl: options.baseUrl,
        defaultModel: options.connectionDefaultModel,
        models: options.models,
        piAuthProvider: options.piAuthProvider,
        modelSelectionMode: options.modelSelectionMode,
        customEndpoint: options.customEndpoint,
        iamCredentials: options.iamCredentials,
        awsRegion: options.awsRegion,
        bedrockAuthMethod: options.bedrockAuthMethod,
      }
  }
}

export function useOnboarding({
  onComplete,
  onAdminAuthenticated,
  initialSetupNeeds,
  initialStep = 'welcome',
  initialApiSetupMethod,
  onDismiss,
  onConfigSaved,
  editingSlug = null,
  existingSlugs = new Set(),
  phoneAuthChallengeProvider,
}: UseOnboardingOptions): UseOnboardingReturn {
  const resolvedInitialStep = resolveInitialStep(initialSetupNeeds, initialStep)

  // Login session owner fencing (P70-AUTH-03): at most one auth request in
  // flight at a time, and every request's receipt is dropped once its epoch
  // has been cancelled (dismiss/relogin/kicked/reset). Neither the password,
  // the code, the raw phone number nor any token is ever logged here.
  const authGateRef = useRef<AuthRequestGate>(createAuthRequestGate())
  const authInFlightRef = useRef(false)
  const authCompletedEpochRef = useRef<number | null>(null)

  // Cancel/supersede any in-flight auth request: its epoch stops being
  // current, so its late receipt can never land. Also releases the single
  // in-flight slot so a fresh login intent can start immediately.
  const cancelInFlightAuth = useCallback(() => {
    authGateRef.current.cancel()
    authInFlightRef.current = false
    authCompletedEpochRef.current = null
  }, [])
  useEffect(() => cancelInFlightAuth, [cancelInFlightAuth])

  const finishAdminAuthentication = useCallback((epoch: number, accountId: string) => {
    if (!authGateRef.current.isCurrent(epoch) || authCompletedEpochRef.current === epoch) return
    authCompletedEpochRef.current = epoch
    setState(resolveAdminLoginSuccessState)
    // Run outside a React state updater/effect: StrictMode replay cannot finish twice.
    if (onAdminAuthenticated) {
      onAdminAuthenticated({ accountId, isCurrent: () => authGateRef.current.isCurrent(epoch) })
    } else {
      onComplete()
    }
    onConfigSaved?.()
  }, [onAdminAuthenticated, onComplete, onConfigSaved])

  // Main wizard state
  const [state, setState] = useState<OnboardingState>({
    step: resolvedInitialStep,
    loginStatus: 'idle',
    credentialStatus: 'idle',
    completionStatus: 'saving',
    apiSetupMethod: initialApiSetupMethod ?? null,
    isExistingUser: initialSetupNeeds?.needsBillingConfig ?? false,
    gitBashStatus: undefined,
    isRecheckingGitBash: false,
    isCheckingGitBash: true, // Start as true until check completes
  })

  useEffect(() => {
    if (!initialSetupNeeds?.needsAdminLogin) return
    setState(s => {
      if (s.step === 'admin-login' || s.step === 'admin-kicked') return s
      return {
        ...s,
        step: 'admin-login',
        loginStatus: 'idle',
        errorMessage: undefined,
      }
    })
  }, [initialSetupNeeds?.needsAdminLogin])

  useEffect(() => {
    if (state.step !== 'admin-login' || state.phoneAuthEnabled !== undefined) return
    let cancelled = false
    window.electronAPI.adminGetAuthConfig()
      .then(async result => {
        if (!cancelled) {
          const discovery = result.phoneAuthEnabled
            ? await window.electronAPI.adminGetPhoneAuthChallengeConfig()
                .catch(() => ({ success: false as const }))
            : { success: false as const }
          if (cancelled) return
          const phoneAuthEnabled = resolvePhoneAuthAvailability(
            result.phoneAuthEnabled,
            phoneAuthChallengeProvider,
            discovery.success,
          )
          setState(s => ({
            ...s,
            phoneAuthEnabled,
            browserLoginEnabled: result.browserLoginEnabled === true,
            ...(result.phoneAuthEnabled && !phoneAuthEnabled
              ? { errorMessage: mapAdminPhoneAuthError({ errorCode: 'phone_auth_configuration_error' }) }
              : {}),
          }))
        }
      })
      .catch(() => {
        if (!cancelled) {
          setState(s => ({ ...s, phoneAuthEnabled: false, browserLoginEnabled: false }))
        }
      })
    return () => {
      cancelled = true
    }
  }, [phoneAuthChallengeProvider, state.step, state.phoneAuthEnabled])

  // POO-225 (OBS-REC-02): when the login step opens, ask the local server
  // (credentials.INSPECT_STORE, never a workspace server) to look at this
  // device's credential file. If it exists but cannot be read or decrypted,
  // the step offers the same recovery entry a failed sign-in would.
  // Best-effort: a failed probe never blocks login.
  useEffect(() => {
    if (state.step !== 'admin-login') return
    if (!isCredentialStoreRecoveryAvailable()) return
    let cancelled = false
    window.electronAPI.inspectCredentialStore()
      .then(status => {
        if (cancelled) return
        if (status.status !== 'unreadable') return
        setState(s => {
          // Never over a recovery already offered, or mid-sign-in.
          if (s.step !== 'admin-login' || s.credentialStoreRecovery || s.loginStatus === 'waiting') return s
          return { ...s, credentialStoreRecovery: { reason: 'startup_check' } }
        })
      })
      .catch(error => {
        // Probe unavailable: sign-in still reports the store problem itself.
        console.warn('[Onboarding] Credential store probe failed:', error)
      })
    return () => {
      cancelled = true
    }
  }, [state.step])

  // Check Git Bash on Windows at mount. If missing, redirect to git-bash step.
  useEffect(() => {
    const checkGitBash = async () => {
      try {
        const status = await window.electronAPI.checkGitBash()
        setState(s => ({
          ...s,
          gitBashStatus: status,
          isCheckingGitBash: false,
          // Redirect to git-bash step when missing on Windows
          ...(status.platform === 'win32' && !status.found && s.step !== 'admin-login' && s.step !== 'admin-kicked'
            ? { step: 'git-bash' as const }
            : {}),
        }))
      } catch (error) {
        console.error('[Onboarding] Failed to check Git Bash:', error)
        // Even on error, allow continuing (will skip git-bash step)
        setState(s => ({ ...s, isCheckingGitBash: false }))
      }
    }
    checkGitBash()
  }, [])

  // Save configuration using the new unified LLM connection API
  // Returns true on success, false on failure (sets errorMessage on failure)
  // `methodOverride` lets callers pass the method explicitly to avoid stale-closure issues
  // (e.g. when called from an async OAuth flow whose closure predates the state update).
  const handleSaveConfig = useCallback(async (
    credential?: string,
    options?: {
      baseUrl?: string
      connectionDefaultModel?: string
      models?: string[]
      piAuthProvider?: string
      modelSelectionMode?: 'automaticallySyncedFromProvider' | 'userDefined3Tier'
      customEndpoint?: CustomEndpointConfig
      iamCredentials?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
      awsRegion?: string
      bedrockAuthMethod?: 'iam_credentials' | 'environment'
    },
    methodOverride?: ApiSetupMethod,
    connectionSlugOverride?: string,
    updateOnly?: boolean,
  ): Promise<boolean> => {
    const method = methodOverride ?? state.apiSetupMethod
    if (!method) {
      return false
    }

    setState(s => ({ ...s, completionStatus: 'saving' }))

    try {
      // Build connection setup from UI state
      const setup = apiSetupMethodToConnectionSetup(method, {
        credential,
        baseUrl: options?.baseUrl,
        connectionDefaultModel: options?.connectionDefaultModel,
        models: options?.models,
        piAuthProvider: options?.piAuthProvider,
        modelSelectionMode: options?.modelSelectionMode,
        customEndpoint: options?.customEndpoint,
        iamCredentials: options?.iamCredentials,
        awsRegion: options?.awsRegion,
        bedrockAuthMethod: options?.bedrockAuthMethod,
      }, connectionSlugOverride ?? editingSlug, existingSlugs)
      // Use new unified API
      const result = await window.electronAPI.setupLlmConnection(
        updateOnly ? { ...setup, updateOnly: true } : setup
      )

      if (result.success) {
        setState(s => ({ ...s, completionStatus: 'complete' }))
        // Notify caller immediately so UI can reflect billing/model changes
        onConfigSaved?.()
        return true
      } else {
        console.error('[Onboarding] Save failed:', result.error)
        setState(s => ({
          ...s,
          completionStatus: 'saving',
          errorMessage: result.error || 'Failed to save configuration',
        }))
        return false
      }
    } catch (error) {
      console.error('[Onboarding] handleSaveConfig error:', error)
      setState(s => ({
        ...s,
        errorMessage: error instanceof Error ? error.message : 'Failed to save configuration',
      }))
      return false
    }
  }, [state.apiSetupMethod, onConfigSaved, editingSlug, existingSlugs])

  // Continue to next step
  const handleContinue = useCallback(async () => {
    switch (state.step) {
      case 'provider-select':
        setState(s => ({ ...s, step: 'complete' }))
        break

      case 'admin-login':
      case 'admin-kicked':
        break

      case 'welcome':
        // On Windows, check if Git Bash is needed
        if (state.gitBashStatus?.platform === 'win32' && !state.gitBashStatus?.found) {
          setState(s => ({ ...s, step: 'git-bash' }))
        } else {
          setState(s => ({ ...s, step: 'complete', completionStatus: 'complete' }))
        }
        break

      case 'git-bash':
        setState(s => ({ ...s, step: 'complete', completionStatus: 'complete' }))
        break

      case 'local-model':
        // Handled by handleSubmitLocalModel
        break

      case 'credentials':
        // Handled by handleSubmitCredential
        break

      case 'complete':
        onComplete()
        break
    }
  }, [state.step, state.gitBashStatus, state.apiSetupMethod, onComplete])

  // Go back to previous step. If at the initial step, call onDismiss instead.
  const handleBack = useCallback(() => {
    if (state.step === initialStep && onDismiss) {
      // Leaving the login intent cancels it here too, same as the admin-login
      // branch below: the in-flight receipt must not land after dismissal.
      cancelInFlightAuth()
      onDismiss()
      return
    }
    switch (state.step) {
      case 'git-bash':
        if (onDismiss) {
          onDismiss()
        }
        break
      case 'provider-select':
        // If on Windows and Git Bash was needed, go back to git-bash step
        if (state.gitBashStatus?.platform === 'win32' && state.gitBashStatus?.found === false) {
          setState(s => ({ ...s, step: 'git-bash' }))
        } else if (onDismiss) {
          onDismiss()
        }
        break
      case 'credentials':
        setState(s => ({ ...s, step: 'provider-select', credentialStatus: 'idle', errorMessage: undefined }))
        break
      case 'local-model':
        setState(s => ({ ...s, step: 'provider-select', credentialStatus: 'idle', errorMessage: undefined }))
        break
      case 'admin-login':
      case 'admin-kicked':
        // Leaving the login screen cancels the login intent: any in-flight
        // auth receipt becomes stale and must not land afterwards.
        cancelInFlightAuth()
        if (onDismiss) {
          onDismiss()
        }
        break
    }
  }, [state.step, state.gitBashStatus, initialStep, onDismiss, cancelInFlightAuth])

  const handleAdminLogin = useCallback(async (identifier: string, password: string) => {
    // Single-flight (P70-AUTH-03): a repeated submit while one request is
    // already waiting must not fire a second RPC.
    if (authInFlightRef.current || authCompletedEpochRef.current === authGateRef.current.begin()) return
    authInFlightRef.current = true
    const epoch = authGateRef.current.begin()
    setState(s => ({ ...s, loginStatus: 'waiting', errorMessage: undefined, credentialStoreNotice: undefined }))

    try {
      const result = await window.electronAPI.adminLogin(identifier, password)
      // Stale receipt (cancelled/superseded intent): drop it — never
      // overwrite newer state or a newer account with an old auth result.
      if (!authGateRef.current.isCurrent(epoch)) return
      if (result.success) {
        finishAdminAuthentication(epoch, result.user.id)
        return
      }

      setState(s => resolveAdminLoginFailureState(s, result))
    } catch (error) {
      if (!authGateRef.current.isCurrent(epoch)) return
      setState(s => resolveAdminLoginFailureState(s, error))
    } finally {
      // Only this request may release the slot; if it was cancelled, a newer
      // request already owns the slot.
      if (authGateRef.current.isCurrent(epoch)) {
        authInFlightRef.current = false
      }
    }
  }, [finishAdminAuthentication])

  const handleAdminSendPhoneCode = useCallback(async (
    phone: string,
  ): Promise<AdminSendPhoneAuthCodeResult> => {
    // Single-flight: a repeated submit never fires a second send RPC. The
    // existing server-safe code keeps the contract without touching the UI.
    if (authInFlightRef.current || authCompletedEpochRef.current === authGateRef.current.begin()) {
      return { success: false, errorCode: 'duplicate_request' }
    }
    authInFlightRef.current = true
    const epoch = authGateRef.current.begin()
    setState(s => ({ ...s, loginStatus: 'waiting', errorMessage: undefined, credentialStoreNotice: undefined }))

    try {
      const result = await sendPhoneAuthCodeWithChallenge(
        phone,
        phoneAuthChallengeProvider,
        (normalizedPhone, challengeToken) =>
          window.electronAPI.adminSendPhoneAuthCode(normalizedPhone, challengeToken),
      )
      if (!authGateRef.current.isCurrent(epoch)) {
        return { success: false, errorCode: 'duplicate_request' }
      }
      if (result.success) {
        setState(s => ({ ...s, loginStatus: 'idle', errorMessage: undefined }))
        return result
      }
      setState(s => ({
        ...s,
        loginStatus: 'error',
        errorMessage: mapAdminPhoneAuthError(result),
      }))
      return result
    } catch (error) {
      if (!authGateRef.current.isCurrent(epoch)) {
        return { success: false, errorCode: 'duplicate_request' }
      }
      setState(s => ({
        ...s,
        loginStatus: 'error',
        errorMessage: mapAdminPhoneAuthError(error),
      }))
      return { success: false, errorCode: 'NETWORK_ERROR' }
    } finally {
      if (authGateRef.current.isCurrent(epoch)) {
        authInFlightRef.current = false
      }
    }
  }, [phoneAuthChallengeProvider])

  const handleAdminVerifyPhoneCode = useCallback(async (phone: string, code: string): Promise<boolean> => {
    // Single-flight: a repeated submit never fires a second verify RPC.
    if (authInFlightRef.current || authCompletedEpochRef.current === authGateRef.current.begin()) return false
    authInFlightRef.current = true
    const epoch = authGateRef.current.begin()
    setState(s => ({ ...s, loginStatus: 'waiting', errorMessage: undefined, credentialStoreNotice: undefined }))

    try {
      const result = await window.electronAPI.adminVerifyPhoneAuthCode(phone, code)
      // Stale receipt from a cancelled/superseded intent: drop it — it must
      // never establish a session for (or overwrite) a newer account.
      if (!authGateRef.current.isCurrent(epoch)) return false
      if (result.success) {
        finishAdminAuthentication(epoch, result.user.id)
        return true
      }
      setState(s => ({
        ...s,
        loginStatus: 'error',
        errorMessage: mapAdminPhoneAuthError(result),
      }))
      return false
    } catch (error) {
      if (!authGateRef.current.isCurrent(epoch)) return false
      setState(s => ({
        ...s,
        loginStatus: 'error',
        errorMessage: mapAdminPhoneAuthError(error),
      }))
      return false
    } finally {
      if (authGateRef.current.isCurrent(epoch)) {
        authInFlightRef.current = false
      }
    }
  }, [finishAdminAuthentication])

  /**
   * POO-338: the browser-login flow. One INIT mints the two secrets (the
   * public flowId and the private pollToken, both held only here — never in a
   * URL), the authorize page opens in the user's default browser where their
   * existing web session confirms in one click, and THIS loop is the login:
   * it polls until the browser side approves (`ready` receipt finishes through
   * the same completion chain as the password/code paths), refuses
   * (`denied`), or gives up (`expired`). Every await re-checks the epoch gate,
   * so cancel/relogin/kicked stops the loop at its next tick.
   */
  const handleAdminBrowserLogin = useCallback(async () => {
    // Single-flight (P70-AUTH-03), the same fence as the other two paths.
    if (authInFlightRef.current || authCompletedEpochRef.current === authGateRef.current.begin()) return
    authInFlightRef.current = true
    const epoch = authGateRef.current.begin()
    setState(s => ({
      ...s,
      loginStatus: 'waiting',
      errorMessage: undefined,
      credentialStoreNotice: undefined,
      browserLoginUrl: undefined,
    }))

    const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

    try {
      const init = await window.electronAPI.adminDesktopLoginInit()
      if (!authGateRef.current.isCurrent(epoch)) return
      if (!init.success) {
        setState(s => ({ ...s, loginStatus: 'error', errorMessage: mapAdminBrowserLoginError(init) }))
        return
      }
      // Open the authorize page best effort: a machine where the OS cannot
      // launch a browser still has the copy-link escape hatch, and the poll
      // loop runs either way.
      try {
        await window.electronAPI.openUrl(init.authorizeUrl)
      } catch (error) {
        console.warn('[Onboarding] Failed to open the authorize URL:', error)
      }
      if (!authGateRef.current.isCurrent(epoch)) return
      setState(s => ({ ...s, browserLoginUrl: init.authorizeUrl }))

      const intervalMs = Math.max(MIN_BROWSER_LOGIN_POLL_INTERVAL_MS, init.pollIntervalMs)
      const expiresAtMs = Date.parse(init.expiresAt) + BROWSER_LOGIN_EXPIRY_GRACE_MS
      let consecutiveFailures = 0

      while (authGateRef.current.isCurrent(epoch)) {
        await sleep(intervalMs)
        if (!authGateRef.current.isCurrent(epoch)) return
        if (Date.now() > expiresAtMs) {
          setState(s => ({ ...s, loginStatus: 'error', errorMessage: i18n.t('onboarding.adminLogin.browserLogin.expired') }))
          return
        }

        let poll: Awaited<ReturnType<typeof window.electronAPI.adminDesktopLoginPoll>>
        try {
          poll = await window.electronAPI.adminDesktopLoginPoll(init.flowId, init.pollToken)
        } catch (error) {
          consecutiveFailures += 1
          if (consecutiveFailures > MAX_BROWSER_LOGIN_POLL_FAILURES) {
            if (!authGateRef.current.isCurrent(epoch)) return
            setState(s => ({ ...s, loginStatus: 'error', errorMessage: mapAdminBrowserLoginError(error) }))
            return
          }
          continue
        }
        if (!poll.success) {
          // Terminal codes end the wait immediately; everything else counts
          // against the resilience budget.
          const code = poll.errorCode
          const terminal = code === 'browser_login_disabled' || code === 'rate_limited'
            || code === 'flow_invalid' || code === 'flow_expired' || code === 'account_disabled'
          if (terminal || consecutiveFailures + 1 > MAX_BROWSER_LOGIN_POLL_FAILURES) {
            if (!authGateRef.current.isCurrent(epoch)) return
            setState(s => ({ ...s, loginStatus: 'error', errorMessage: mapAdminBrowserLoginError(poll) }))
            return
          }
          consecutiveFailures += 1
          continue
        }
        consecutiveFailures = 0

        if (poll.status === 'pending') continue
        if (!authGateRef.current.isCurrent(epoch)) return
        if (poll.status === 'ready') {
          // The browser side approved: complete exactly like a password or
          // code sign-in (snapshot, connection sync, App initialization).
          finishAdminAuthentication(epoch, poll.user.id)
          return
        }
        // denied / expired: terminal by design, with their own copy.
        setState(s => ({
          ...s,
          loginStatus: 'error',
          errorMessage: i18n.t(poll.status === 'denied'
            ? 'onboarding.adminLogin.browserLogin.denied'
            : 'onboarding.adminLogin.browserLogin.expired'),
        }))
        return
      }
    } catch (error) {
      if (!authGateRef.current.isCurrent(epoch)) return
      setState(s => ({ ...s, loginStatus: 'error', errorMessage: mapAdminBrowserLoginError(error) }))
    } finally {
      // Only this request may release the slot; if it was cancelled, a newer
      // request already owns the slot.
      if (authGateRef.current.isCurrent(epoch)) {
        authInFlightRef.current = false
      }
    }
  }, [finishAdminAuthentication])

  const authCancellationRef = useRef(false)
  const handleAdminCancelLogin = useCallback(async () => {
    if (authCancellationRef.current) return
    authCancellationRef.current = true
    cancelInFlightAuth()
    // Keep the single-flight slot until Main acknowledges the cancellation;
    // otherwise a fresh login could race ahead of the logout fence.
    authInFlightRef.current = true
    const epoch = authGateRef.current.begin()
    try {
      const result = await window.electronAPI.adminLogout()
      if (!authGateRef.current.isCurrent(epoch)) return
      if (result.success) {
        setState(s => ({ ...s, step: 'admin-login', loginStatus: 'idle', errorMessage: undefined }))
      } else {
        setState(s => resolveAdminLoginFailureState(s, result))
      }
    } catch (error) {
      if (authGateRef.current.isCurrent(epoch)) {
        setState(s => resolveAdminLoginFailureState(s, error))
      }
    } finally {
      authCancellationRef.current = false
      if (authGateRef.current.isCurrent(epoch)) authInFlightRef.current = false
    }
  }, [cancelInFlightAuth])

  const handleAdminRelogin = useCallback((loginMessage?: string) => {
    cancelInFlightAuth()
    setState(s => resolveAdminReloginState(s, loginMessage))
  }, [cancelInFlightAuth])

  // POO-225: perform the backup-and-reset the login step's confirm dialog
  // just agreed to. Main backs the unreadable file up and rebuilds the store
  // under the write lock; a failure reports what (if anything) was kept so
  // the dialog can stay open with the facts. Cancel happens in the dialog and
  // never reaches here.
  const credentialStoreResetInFlightRef = useRef(false)
  const handleResetCredentialStore = useCallback(async (): Promise<CredentialStoreResetOutcome> => {
    if (credentialStoreResetInFlightRef.current) {
      return { ok: false, message: i18n.t('onboarding.adminLogin.genericError') }
    }
    credentialStoreResetInFlightRef.current = true
    cancelInFlightAuth()
    try {
      const result = await window.electronAPI.backupAndResetCredentialStore()
      if (!result.success) {
        console.warn('[Onboarding] Credential store backup and reset failed:', result.errorCode)
        return { ok: false, message: mapCredentialStoreResetFailure(result) }
      }
      setState(s => ({
        ...s,
        step: 'admin-login',
        loginStatus: 'idle',
        errorMessage: undefined,
        credentialStoreRecovery: undefined,
        credentialStoreNotice: 'reset_done',
      }))
      return { ok: true }
    } catch (error) {
      console.error('[Onboarding] Credential store backup and reset failed:', error)
      return { ok: false, message: mapCredentialStoreResetFailure({}) }
    } finally {
      credentialStoreResetInFlightRef.current = false
    }
  }, [cancelInFlightAuth])

  const showAdminKicked = useCallback(() => {
    cancelInFlightAuth()
    setState(resolveAdminKickedState)
  }, [cancelInFlightAuth])

  // Select API setup method (legacy — kept for direct edit flows)
  const handleSelectApiSetupMethod = useCallback((method: ApiSetupMethod) => {
    setState(s => ({ ...s, apiSetupMethod: method }))
  }, [])

  // Submit credential (API key + optional endpoint config)
  // Tests the connection first before saving to catch issues early
  const handleSubmitCredential = useCallback(async (data: ApiKeySubmitData) => {
    setState(s => ({ ...s, credentialStatus: 'validating', errorMessage: undefined }))

    const isPiApiKeyFlow = state.apiSetupMethod === 'pi_api_key'

    try {
      // Bedrock (Pi+amazon-bedrock) — skip API key validation and connection test
      if (data.bedrockAuthMethod) {
        const saved = await handleSaveConfig(undefined, {
          baseUrl: data.baseUrl,
          connectionDefaultModel: data.connectionDefaultModel,
          models: data.models,
          piAuthProvider: data.piAuthProvider,
          modelSelectionMode: data.modelSelectionMode,
          iamCredentials: data.iamCredentials,
          awsRegion: data.awsRegion,
          bedrockAuthMethod: data.bedrockAuthMethod,
        })
        if (saved) {
          setState(s => ({ ...s, credentialStatus: 'success', step: 'complete' }))
        } else {
          setState(s => ({ ...s, credentialStatus: 'error' }))
        }
        return
      }

      // When editing an existing connection, API key is optional (empty = keep existing credential)
      if (!data.apiKey.trim() && editingSlug) {
        const saved = await handleSaveConfig(undefined, {
          baseUrl: data.baseUrl,
          connectionDefaultModel: data.connectionDefaultModel,
          models: data.models,
          piAuthProvider: data.piAuthProvider,
          modelSelectionMode: data.modelSelectionMode,
          customEndpoint: data.customEndpoint,
        })
        if (saved) {
          setState(s => ({ ...s, credentialStatus: 'success', step: 'complete' }))
        } else {
          setState(s => ({ ...s, credentialStatus: 'error' }))
        }
        return
      }

      // API key validation differs by endpoint locality:
      // - Local/loopback custom endpoints may be keyless (e.g. Ollama)
      // - Non-local endpoints require an API key
      const isLoopbackCustomEndpoint = isLoopbackEndpoint(data.baseUrl)
      if (isPiApiKeyFlow) {
        if (!data.apiKey.trim() && !isLoopbackCustomEndpoint) {
          setState(s => ({
            ...s,
            credentialStatus: 'error',
            errorMessage: 'Please enter a valid API key',
          }))
          return
        }
      } else {
        if (!data.apiKey.trim() && !isLoopbackCustomEndpoint) {
          setState(s => ({
            ...s,
            credentialStatus: 'error',
            errorMessage: 'Please enter a valid API key',
          }))
          return
        }
      }

      // Validate connection by spawning a lightweight subprocess test.
      // Custom endpoint protocol routes through PiAgent at runtime, so test with Pi too.
      const setupTestProvider = data.customEndpoint ? 'pi' : (isPiApiKeyFlow ? 'pi' : 'anthropic')
      const testResult = await window.electronAPI.testLlmConnectionSetup({
        provider: setupTestProvider,
        apiKey: data.apiKey,
        baseUrl: data.baseUrl,
        model: data.models?.[0],
        piAuthProvider: data.piAuthProvider,
        customEndpoint: data.customEndpoint,
      })

      if (!testResult.success) {
        setState(s => ({
          ...s,
          credentialStatus: 'error',
          errorMessage: testResult.error || 'Connection test failed',
        }))
        return
      }

      const saved = await handleSaveConfig(data.apiKey, {
        baseUrl: data.baseUrl,
        connectionDefaultModel: data.connectionDefaultModel,
        models: data.models,
        piAuthProvider: data.piAuthProvider,
        modelSelectionMode: data.modelSelectionMode,
        customEndpoint: data.customEndpoint,
      })

      if (saved) {
        setState(s => ({
          ...s,
          credentialStatus: 'success',
          step: 'complete',
        }))
      } else {
        // Save failed — error is already set by handleSaveConfig, stay on credentials step
        setState(s => ({ ...s, credentialStatus: 'error' }))
      }
    } catch (error) {
      setState(s => ({
        ...s,
        credentialStatus: 'error',
        errorMessage: error instanceof Error ? error.message : 'Validation failed',
      }))
    }
  }, [handleSaveConfig, state.apiSetupMethod])

  // Save config, validate the connection, and update state accordingly.
  // Shared by all OAuth flows after tokens are captured.
  // `method` is passed explicitly to break the stale-closure chain — the OAuth
  // await crosses renders, so handleSaveConfig's closure may have an outdated
  // state.apiSetupMethod.
  const saveAndValidateConnection = useCallback(async (connectionSlug: string, method: ApiSetupMethod, credential?: string, updateOnly?: boolean): Promise<boolean> => {
    const saved = await handleSaveConfig(credential, undefined, method, connectionSlug, updateOnly)
    if (!saved) {
      setState(s => ({ ...s, credentialStatus: 'error' }))
      return false
    }
    const testResult = await window.electronAPI.testLlmConnection(connectionSlug)
    if (testResult.success) {
      setState(s => ({ ...s, credentialStatus: 'success', step: 'complete' }))
      return true
    } else {
      setState(s => ({ ...s, credentialStatus: 'error', errorMessage: testResult.error || 'Connection test failed' }))
      return false
    }
  }, [handleSaveConfig])

  // Two-step OAuth flow state
  const [isWaitingForCode, setIsWaitingForCode] = useState(false)

  // Copilot device code (displayed during device flow)
  const [copilotDeviceCode, setCopilotDeviceCode] = useState<{ userCode: string; verificationUri: string } | undefined>()

  // Start OAuth flow (Claude or ChatGPT depending on selected method)
  const handleStartOAuth = useCallback(async (methodOverride?: ApiSetupMethod, connectionSlugOverride?: string) => {
    const effectiveMethod = methodOverride ?? state.apiSetupMethod

    if (methodOverride && methodOverride !== state.apiSetupMethod) {
      setState(s => ({
        ...s,
        apiSetupMethod: methodOverride,
        step: 'credentials',
        credentialStatus: 'validating',
        errorMessage: undefined,
      }))
    } else {
      setState(s => ({ ...s, credentialStatus: 'validating', errorMessage: undefined }))
    }

    if (!effectiveMethod) {
      setState(s => ({
        ...s,
        credentialStatus: 'error',
        errorMessage: 'Select an authentication method first.',
      }))
      return
    }

    try {
      // ChatGPT OAuth (single-step flow - opens browser, captures tokens automatically)
      if (effectiveMethod === 'pi_chatgpt_oauth') {
        const effectiveEditingSlug = connectionSlugOverride ?? editingSlug
        const isReauth = !!effectiveEditingSlug
        const connectionSlug = apiSetupMethodToConnectionSetup(effectiveMethod, {}, effectiveEditingSlug, existingSlugs).slug
        const result = await window.electronAPI.startChatGptOAuth(connectionSlug)

        if (result.success) {
          await saveAndValidateConnection(connectionSlug, effectiveMethod, undefined, isReauth)
        } else {
          setState(s => ({
            ...s,
            credentialStatus: 'error',
            errorMessage: result.error || 'ChatGPT authentication failed',
          }))
        }
        return
      }

      // Copilot OAuth (device flow — polls for token after user enters code on GitHub)
      if (effectiveMethod === 'pi_copilot_oauth') {
        const effectiveEditingSlug = connectionSlugOverride ?? editingSlug
        const isReauth = !!effectiveEditingSlug
        const connectionSlug = apiSetupMethodToConnectionSetup(effectiveMethod, {}, effectiveEditingSlug, existingSlugs).slug

        // Subscribe to device code event before starting the flow
        const cleanup = window.electronAPI.onCopilotDeviceCode((data) => {
          setCopilotDeviceCode(data)
        })

        try {
          const result = await window.electronAPI.startCopilotOAuth(connectionSlug)

          if (result.success) {
            await saveAndValidateConnection(connectionSlug, effectiveMethod, undefined, isReauth)
          } else {
            setState(s => ({
              ...s,
              credentialStatus: 'error',
              errorMessage: result.error || 'GitHub authentication failed',
            }))
          }
        } finally {
          cleanup()
          setCopilotDeviceCode(undefined)
        }
        return
      }

      // Claude OAuth (two-step flow - opens browser, user copies code)
      // Remaining method must be claude_oauth
      if (effectiveMethod !== 'claude_oauth') {
        setState(s => ({
          ...s,
          credentialStatus: 'error',
          errorMessage: 'This connection uses API keys, not OAuth.',
        }))
        return
      }

      const result = await window.electronAPI.startClaudeOAuth()

      if (result.success) {
        // Browser opened successfully, now waiting for user to copy the code
        setIsWaitingForCode(true)
        setState(s => ({ ...s, credentialStatus: 'idle' }))
      } else {
        setState(s => ({
          ...s,
          credentialStatus: 'error',
          errorMessage: result.error || 'Failed to start OAuth',
        }))
      }
    } catch (error) {
      setState(s => ({
        ...s,
        credentialStatus: 'error',
        errorMessage: error instanceof Error ? error.message : 'OAuth failed',
      }))
    }
  }, [state.apiSetupMethod, saveAndValidateConnection, editingSlug, existingSlugs])

  // Map ProviderChoice → ApiSetupMethod and navigate to the right step
  const handleSelectProvider = useCallback((choice: ProviderChoice) => {
    const CHOICE_TO_METHOD: Record<Exclude<ProviderChoice, 'local'>, ApiSetupMethod> = {
      claude: 'claude_oauth',
      chatgpt: 'pi_chatgpt_oauth',
      copilot: 'pi_copilot_oauth',
      api_key: 'pi_api_key',
    }

    if (choice === 'local') {
      // Local uses anthropic_api_key with custom endpoint (Ollama doesn't need an API key)
      setState(s => ({ ...s, step: 'local-model', apiSetupMethod: 'anthropic_api_key', credentialStatus: 'idle', errorMessage: undefined }))
      return
    }

    const method = CHOICE_TO_METHOD[choice]
    setState(s => ({
      ...s,
      apiSetupMethod: method,
      step: 'credentials',
      credentialStatus: 'idle',
      errorMessage: undefined,
    }))

    // OAuth methods start immediately
    if (choice === 'claude' || choice === 'chatgpt' || choice === 'copilot') {
      // Defer to next tick so state is updated before handleStartOAuth reads it
      setTimeout(() => handleStartOAuth(method), 0)
    }
  }, [handleStartOAuth])

  // Submit authorization code (second step of OAuth flow)
  const handleSubmitAuthCode = useCallback(async (code: string) => {
    if (!code.trim()) {
      setState(s => ({
        ...s,
        credentialStatus: 'error',
        errorMessage: 'Please enter the authorization code',
      }))
      return
    }

    setState(s => ({ ...s, credentialStatus: 'validating', errorMessage: undefined }))

    try {
      const connectionSlug = apiSetupMethodToConnectionSetup('claude_oauth', {}, editingSlug, existingSlugs).slug
      const result = await window.electronAPI.exchangeClaudeCode(code.trim(), connectionSlug)

      if (result.success && result.token) {
        setIsWaitingForCode(false)
        await saveAndValidateConnection(connectionSlug, 'claude_oauth', result.token, !!editingSlug)
      } else {
        setState(s => ({
          ...s,
          credentialStatus: 'error',
          errorMessage: result.error || 'Failed to exchange code',
        }))
      }
    } catch (error) {
      setState(s => ({
        ...s,
        credentialStatus: 'error',
        errorMessage: error instanceof Error ? error.message : 'Failed to exchange code',
      }))
    }
  }, [saveAndValidateConnection, editingSlug, existingSlugs])

  // Submit local model configuration (Ollama or any OpenAI-compatible local server)
  const handleSubmitLocalModel = useCallback(async (data: LocalModelSubmitData) => {
    setState(s => ({ ...s, credentialStatus: 'validating', errorMessage: undefined }))

    try {
      // apiSetupMethod was set to 'anthropic_api_key' when entering local-model step
      const saved = await handleSaveConfig(undefined, {
        baseUrl: data.baseUrl,
        connectionDefaultModel: data.model,
        models: data.models,
        customEndpoint: { api: 'openai-completions' },
      })

      if (saved) {
        setState(s => ({ ...s, credentialStatus: 'success', step: 'complete' }))
      } else {
        setState(s => ({ ...s, credentialStatus: 'error' }))
      }
    } catch (error) {
      setState(s => ({
        ...s,
        credentialStatus: 'error',
        errorMessage: error instanceof Error ? error.message : 'Failed to save configuration',
      }))
    }
  }, [handleSaveConfig])

  // Cancel OAuth flow
  const handleCancelOAuth = useCallback(async () => {
    setIsWaitingForCode(false)
    setState(s => ({ ...s, credentialStatus: 'idle', errorMessage: undefined }))
    // Clear OAuth state on backend
    await window.electronAPI.clearClaudeOAuthState()
  }, [])

  // Git Bash handlers (Windows only)
  const handleBrowseGitBash = useCallback(async () => {
    return window.electronAPI.browseForGitBash()
  }, [])

  const handleUseGitBashPath = useCallback(async (path: string) => {
    const result = await window.electronAPI.setGitBashPath(path)
    if (result.success) {
      // Update state to mark Git Bash as found and continue
      setState(s => ({
        ...s,
        gitBashStatus: { ...s.gitBashStatus!, found: true, path },
        step: 'complete',
        completionStatus: 'complete',
      }))
    } else {
      setState(s => ({
        ...s,
        errorMessage: result.error || 'Invalid path',
      }))
    }
  }, [])

  const handleRecheckGitBash = useCallback(async () => {
    setState(s => ({ ...s, isRecheckingGitBash: true }))
    try {
      const status = await window.electronAPI.checkGitBash()
      setState(s => ({
        ...s,
        gitBashStatus: status,
        isRecheckingGitBash: false,
        // If found, automatically continue to next step
        step: status.found ? 'complete' : s.step,
        completionStatus: status.found ? 'complete' : s.completionStatus,
      }))
    } catch (error) {
      console.error('[Onboarding] Failed to recheck Git Bash:', error)
      setState(s => ({ ...s, isRecheckingGitBash: false }))
    }
  }, [])

  const handleClearError = useCallback(() => {
    setState(s => ({ ...s, errorMessage: undefined }))
  }, [])

  // Skip setup — user chose "Setup later"
  const handleSkipSetup = useCallback(async () => {
    try {
      await window.electronAPI.deferSetup()
    } catch (error) {
      console.error('[Onboarding] Failed to defer setup:', error)
    }
    onComplete()
  }, [onComplete])

  // Finish onboarding
  const handleFinish = useCallback(() => {
    if (authCompletedEpochRef.current === authGateRef.current.begin()) return
    onComplete()
  }, [onComplete])

  // Cancel onboarding
  const handleCancel = useCallback(() => {
    cancelInFlightAuth()
    setState(s => ({ ...s, step: 'welcome' }))
  }, [cancelInFlightAuth])

  // Jump directly to credentials step with a pre-set method (for editing existing connections)
  const jumpToCredentials = useCallback((method: ApiSetupMethod) => {
    setState(s => ({
      ...s,
      step: 'credentials' as const,
      apiSetupMethod: method,
      credentialStatus: 'idle' as const,
      errorMessage: undefined,
    }))
  }, [])

  // Reset onboarding to initial state (used after logout or modal close)
  const reset = useCallback(() => {
    cancelInFlightAuth()
    setState({
      step: resolvedInitialStep,
      loginStatus: 'idle',
      credentialStatus: 'idle',
      completionStatus: 'saving',
      apiSetupMethod: initialApiSetupMethod ?? null,
      isExistingUser: initialSetupNeeds?.needsBillingConfig ?? false,
      errorMessage: undefined,
    })
    setIsWaitingForCode(false)
    // Clean up any pending OAuth state
    window.electronAPI.clearClaudeOAuthState().catch(() => {
      // Ignore errors - state may not exist
    })
  }, [resolvedInitialStep, initialApiSetupMethod, initialSetupNeeds?.needsBillingConfig, cancelInFlightAuth])

  return {
    state,
    handleContinue,
    handleBack,
    handleSelectProvider,
    handleSelectApiSetupMethod,
    handleSubmitCredential,
    handleAdminLogin,
    handleAdminCancelLogin,
    handleAdminSendPhoneCode,
    handleAdminVerifyPhoneCode,
    handleAdminBrowserLogin,
    handleAdminRelogin,
    showAdminKicked,
    handleResetCredentialStore,
    handleSubmitLocalModel,
    handleStartOAuth,
    // Two-step OAuth flow
    isWaitingForCode,
    handleSubmitAuthCode,
    handleCancelOAuth,
    // Copilot device code
    copilotDeviceCode,
    // Git Bash (Windows)
    handleBrowseGitBash,
    handleUseGitBashPath,
    handleRecheckGitBash,
    handleClearError,
    handleSkipSetup,
    handleFinish,
    handleCancel,
    jumpToCredentials,
    reset,
  }
}
