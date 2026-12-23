/**
 * Credential Manager
 *
 * Main interface for credential storage. Uses encrypted file storage
 * for cross-platform compatibility without OS keychain prompts.
 */

import type { CredentialBackend, CredentialCompareAndSwapResult, CredentialPresenceStatus, CredentialStoreBackupAndResetResult, CredentialStoreStatus } from './backends/types.ts';
import type { CredentialId, CredentialType, StoredCredential, CredentialHealthStatus, CredentialHealthIssue } from './types.ts';
import type { LlmAuthType, LlmProviderType } from '../config/llm-connections.ts';
import { CredentialStorageError, SecureStorageBackend } from './backends/secure-storage.ts';
import { debug } from '../utils/debug.ts';

const invocationCredentials = new Map<string, StoredCredential>();

function invocationCredentialKey(id: CredentialId): string {
  return JSON.stringify(id);
}

/**
 * Process-local, read-only credential overlay used by a CLI execution runtime.
 * OAuth refreshes still go through the normal shared backend; only credentials
 * explicitly supplied for this invocation are served from this map.
 */
export function setInvocationCredential(id: CredentialId, credential: StoredCredential): void {
  invocationCredentials.set(invocationCredentialKey(id), { ...credential });
}

export function clearInvocationCredentials(): void {
  invocationCredentials.clear();
}

export class CredentialManager {
  private backends: CredentialBackend[] = [];
  private writeBackend: CredentialBackend | null = null;
  private initialized = false;
  private initPromise: Promise<void> | null = null;

  /**
   * Explicitly initialize the credential manager.
   * This is optional - methods auto-initialize via ensureInitialized().
   * Use this for eager initialization at app startup if desired.
   */
  async initialize(): Promise<void> {
    await this.ensureInitialized();
  }

  /**
   * Internal: ensure initialization has completed.
   * Called automatically by all public methods.
   */
  private async ensureInitialized(): Promise<void> {
    if (this.initialized) {
      return;
    }
    // Prevent race condition with concurrent initialization
    if (this.initPromise) {
      return this.initPromise;
    }

    // Clear promise on failure so initialization can be retried
    this.initPromise = this._doInitialize().catch((err) => {
      this.initPromise = null;
      throw err;
    });
    await this.initPromise;
  }

  private ensureInitializedSync(): void {
    if (this.initialized) {
      return;
    }

    // SecureStorageBackend is always available and is currently the only
    // credential backend. This sync path exists for sync callers such as
    // saveSourceConfig(), where fire-and-forget cleanup can race immediate reloads.
    const backend = new SecureStorageBackend();
    this.backends = [backend];
    this.writeBackend = backend;
    this.initialized = true;
    this.initPromise = null;
    debug(`[CredentialManager] Backend available: ${backend.name} (priority ${backend.priority})`);
    debug(`[CredentialManager] Using backend: ${backend.name}`);
  }

  private async _doInitialize(): Promise<void> {
    const potentialBackends: CredentialBackend[] = [
      new SecureStorageBackend(),
    ];
    const availableBackends: CredentialBackend[] = [];

    // Check which backends are available
    for (const backend of potentialBackends) {
      if (await backend.isAvailable()) {
        availableBackends.push(backend);
        debug(`[CredentialManager] Backend available: ${backend.name} (priority ${backend.priority})`);
      }
    }

    // A synchronous caller may have initialized the singleton while the async
    // availability checks above were in flight. In that case, keep the sync state
    // instead of appending duplicate backends.
    if (this.initialized) return;

    // Sort by priority (highest first)
    availableBackends.sort((a, b) => b.priority - a.priority);
    this.backends = availableBackends;

    // Use the first available backend for writing
    this.writeBackend = this.backends[0] || null;

    if (this.writeBackend) {
      debug(`[CredentialManager] Using backend: ${this.writeBackend.name}`);
    } else {
      debug(`[CredentialManager] WARNING: No backend available.`);
    }

    this.initialized = true;
  }

  /** Get the name of the active write backend */
  getActiveBackendName(): string | null {
    return this.writeBackend?.name || null;
  }

  /**
   * Get a credential by ID, trying all backends.
   * Automatically initializes if needed.
   */
  async get(id: CredentialId): Promise<StoredCredential | null> {
    const invocation = invocationCredentials.get(invocationCredentialKey(id));
    if (invocation) return { ...invocation };
    return this.getFromBackends(id, false);
  }

  /** Read the shared backend directly, bypassing invocation overlays. */
  async getPersisted(id: CredentialId): Promise<StoredCredential | null> {
    return this.getFromBackends(id, true);
  }

  private async getFromBackends(
    id: CredentialId,
    fresh: boolean,
  ): Promise<StoredCredential | null> {
    await this.ensureInitialized();

    for (const backend of this.backends) {
      try {
        const cred = fresh && backend.getFresh
          ? await backend.getFresh(id)
          : await backend.get(id);
        if (cred) {
          debug(`[CredentialManager] Found ${id.type} in ${backend.name}`);
          return cred;
        }
      } catch (err) {
        debug(`[CredentialManager] Error reading from ${backend.name}:`, err);
      }
    }

    return null;
  }

  /**
   * Set a credential using the write backend.
   * Automatically initializes if needed.
   */
  async set(id: CredentialId, credential: StoredCredential): Promise<void> {
    await this.ensureInitialized();

    if (!this.writeBackend) {
      throw new Error('No writable credential backend available');
    }

    await this.writeBackend.set(id, credential);
    const invocationKey = invocationCredentialKey(id);
    if (invocationCredentials.has(invocationKey)) {
      // OAuth refreshes are the one permitted shared write during a CLI
      // invocation. Keep the process-local overlay aligned with the atomic
      // shared update so later reads in the same Thread see the rotated token.
      invocationCredentials.set(invocationKey, { ...credential });
    }
    debug(`[CredentialManager] Saved ${id.type} to ${this.writeBackend.name}`);
  }

  /**
   * Cross-process compare-and-swap used for OAuth rotation. A stale refresher
   * cannot overwrite or delete a newer token written by another process.
   */
  async compareAndSwap(
    id: CredentialId,
    expected: Pick<StoredCredential, 'value' | 'refreshToken'>,
    replacement: StoredCredential | null,
  ): Promise<CredentialCompareAndSwapResult> {
    await this.ensureInitialized();
    if (!this.writeBackend?.compareAndSwap) {
      throw new Error('Credential backend does not support atomic compare-and-swap');
    }
    const result = await this.writeBackend.compareAndSwap(id, expected, replacement);
    const key = invocationCredentialKey(id);
    if (invocationCredentials.has(key)) {
      if (result.current) invocationCredentials.set(key, { ...result.current });
      else invocationCredentials.delete(key);
    }
    return result;
  }

  /**
   * Serialize a credential workflow across Electron and CLI processes without
   * blocking unrelated identities. OAuth refresh uses one scope per connection.
   */
  async withExclusiveLease<T>(scope: string, operation: () => Promise<T>): Promise<T> {
    await this.ensureInitialized();
    if (!this.writeBackend?.withExclusiveLease) {
      throw new Error('Credential backend does not support cross-process leases');
    }
    return this.writeBackend.withExclusiveLease(scope, operation);
  }

  /**
   * Delete a credential from all backends.
   * Automatically initializes if needed.
   */
  async delete(id: CredentialId): Promise<boolean> {
    await this.ensureInitialized();

    let deleted = false;
    for (const backend of this.backends) {
      try {
        if (await backend.delete(id)) {
          deleted = true;
          debug(`[CredentialManager] Deleted ${id.type} from ${backend.name}`);
        }
      } catch (err) {
        debug(`[CredentialManager] Error deleting from ${backend.name}:`, err);
      }
    }

    const deletedInvocation = invocationCredentials.delete(invocationCredentialKey(id));
    return deleted || deletedInvocation;
  }

  deleteSync(id: CredentialId): boolean {
    this.ensureInitializedSync();

    let deleted = false;
    for (const backend of this.backends) {
      if (!backend.deleteSync) {
        debug(`[CredentialManager] Backend ${backend.name} does not support synchronous delete`);
        continue;
      }

      try {
        if (backend.deleteSync(id)) {
          deleted = true;
          debug(`[CredentialManager] Deleted ${id.type} from ${backend.name}`);
        }
      } catch (err) {
        debug(`[CredentialManager] Error deleting from ${backend.name}:`, err);
      }
    }

    const deletedInvocation = invocationCredentials.delete(invocationCredentialKey(id));
    return deleted || deletedInvocation;
  }

  /**
   * List credentials matching a filter.
   * Automatically initializes if needed.
   */
  async list(filter?: Partial<CredentialId>): Promise<CredentialId[]> {
    await this.ensureInitialized();

    const seen = new Set<string>();
    const results: CredentialId[] = [];

    for (const backend of this.backends) {
      try {
        const ids = await backend.list(filter);
        for (const id of ids) {
          const key = JSON.stringify(id);
          if (!seen.has(key)) {
            seen.add(key);
            results.push(id);
          }
        }
      } catch (err) {
        debug(`[CredentialManager] Error listing from ${backend.name}:`, err);
      }
    }

    return results;
  }

  // ============================================================
  // Convenience Methods
  // ============================================================

  /** Get Anthropic API key */
  async getApiKey(): Promise<string | null> {
    const cred = await this.get({ type: 'anthropic_api_key' });
    return cred?.value || null;
  }

  /** Set Anthropic API key */
  async setApiKey(key: string): Promise<void> {
    await this.set({ type: 'anthropic_api_key' }, { value: key });
  }

  /** Get Claude OAuth token */
  async getClaudeOAuth(): Promise<string | null> {
    const cred = await this.get({ type: 'claude_oauth' });
    return cred?.value || null;
  }

  /** Set Claude OAuth token */
  async setClaudeOAuth(token: string): Promise<void> {
    await this.set({ type: 'claude_oauth' }, { value: token });
  }

  /** Get Claude OAuth credentials (with refresh token, expiry, and source) */
  async getClaudeOAuthCredentials(): Promise<{
    accessToken: string;
    refreshToken?: string;
    expiresAt?: number;
    /** Where the token came from: 'native' (our OAuth), 'cli' (Claude CLI import), or undefined (unknown) */
    source?: 'native' | 'cli';
  } | null> {
    const cred = await this.get({ type: 'claude_oauth' });
    if (!cred) return null;

    return {
      accessToken: cred.value,
      refreshToken: cred.refreshToken,
      expiresAt: cred.expiresAt,
      source: cred.source as 'native' | 'cli' | undefined,
    };
  }

  /** Set Claude OAuth credentials (with refresh token, expiry, and source) */
  async setClaudeOAuthCredentials(credentials: {
    accessToken: string;
    refreshToken?: string;
    expiresAt?: number;
    /** Where the token came from: 'native' (our OAuth), 'cli' (Claude CLI import) */
    source?: 'native' | 'cli';
  }): Promise<void> {
    await this.set({ type: 'claude_oauth' }, {
      value: credentials.accessToken,
      refreshToken: credentials.refreshToken,
      expiresAt: credentials.expiresAt,
      source: credentials.source,
    });
  }

  /** Get admin access/refresh tokens. */
  /**
   * Discriminative admin-credential presence inspection for startup
   * restore. `absent` requires every backend to support the inspection AND
   * confirm the credential does not exist; any backend that reports the
   * credential exists but cannot be read, decrypted or validated — or a
   * backend that cannot confirm presence at all — yields
   * `unreadable_or_invalid` so callers fail closed instead of degrading to
   * signed-out.
   *
   * Mixed-backend aggregation is deliberately conservative: `found` from
   * any backend wins immediately; `unreadable_or_invalid` from any backend
   * dominates a bare `absent` from another; a backend without inspection
   * support demotes a cross-backend `absent` to
   * `unreadable_or_invalid` because absence could never be confirmed for
   * it.
   */
  async inspectAdminCredentialPresence(): Promise<CredentialPresenceStatus> {
    await this.ensureInitialized();
    let sawUnreadable = false;
    let sawUnreadableReason = 'one or more credential backends could not be read';
    let sawUnsupported = false;
    for (const backend of this.backends) {
      if (!backend.inspectCredentialPresence) {
        sawUnsupported = true;
        continue;
      }
      const result = await backend.inspectCredentialPresence({ type: 'admin_token' });
      if (result.status === 'found') return result;
      if (result.status === 'unreadable_or_invalid') {
        sawUnreadable = true;
        sawUnreadableReason = result.reason;
      }
    }
    if (sawUnreadable) {
      return { status: 'unreadable_or_invalid', reason: sawUnreadableReason };
    }
    if (sawUnsupported) {
      return {
        status: 'unreadable_or_invalid',
        reason: 'presence cannot be confirmed for all credential backends',
      };
    }
    return { status: 'absent' };
  }

  /**
   * POO-225: store-level readability across every backend. `unreadable` from
   * any backend wins; otherwise `ready` as soon as one backend holds a
   * readable file, else `absent`.
   */
  async inspectStore(): Promise<CredentialStoreStatus> {
    await this.ensureInitialized();
    let anyReady = false;
    for (const backend of this.backends) {
      if (!backend.inspectStore) continue;
      const result = await backend.inspectStore();
      if (result.status === 'unreadable') return result;
      if (result.status === 'ready') anyReady = true;
    }
    return anyReady ? { status: 'ready' } : { status: 'absent' };
  }

  /**
   * POO-225: back up the local credential files and rebuild an empty store.
   * Only the write backend can do this; a backend without support rejects
   * with LOCAL_CREDENTIAL_WRITE_FAILED and nothing is touched.
   */
  async backupAndResetStore(): Promise<CredentialStoreBackupAndResetResult> {
    await this.ensureInitialized();
    const backend = this.writeBackend;
    if (!backend?.backupAndReset) {
      throw new CredentialStorageError(
        'LOCAL_CREDENTIAL_WRITE_FAILED',
        'No credential backend supports backup and reset',
      );
    }
    return backend.backupAndReset();
  }

  async getAdminTokens(): Promise<{
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
    userId: string;
    username: string;
    displayName?: string;
    avatarUrl?: string;
    role?: string;
    groupIds?: string[];
  } | null> {
    const cred = await this.get({ type: 'admin_token' });
    if (!cred || !cred.refreshToken || !cred.expiresAt || !cred.userId || !cred.username) {
      return null;
    }

    return {
      accessToken: cred.value,
      refreshToken: cred.refreshToken,
      expiresAt: cred.expiresAt,
      userId: cred.userId,
      username: cred.username,
      displayName: cred.displayName,
      avatarUrl: cred.avatarUrl,
      role: cred.adminRole,
      groupIds: cred.adminGroupIds,
    };
  }

  /** Set admin access/refresh tokens. */
  async setAdminTokens(data: {
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
    userId: string;
    username: string;
    displayName?: string;
    avatarUrl?: string;
    role?: string;
    groupIds?: string[];
  }): Promise<void> {
    await this.set({ type: 'admin_token' }, {
      value: data.accessToken,
      refreshToken: data.refreshToken,
      expiresAt: data.expiresAt,
      userId: data.userId,
      username: data.username,
      displayName: data.displayName,
      avatarUrl: data.avatarUrl,
      adminRole: data.role,
      adminGroupIds: data.groupIds,
    });
  }

  /** Delete admin access/refresh tokens. */
  async deleteAdminTokens(): Promise<boolean> {
    // Logout is a durable identity transition. The general best-effort delete
    // API cannot acknowledge it: storage errors and unverifiable reads must
    // propagate rather than masquerade as an absent credential.
    await this.ensureInitialized();
    const id: CredentialId = { type: 'admin_token' };
    let deleted = false;
    for (const backend of this.backends) {
      deleted = await backend.delete(id) || deleted;
      const presence = await backend.inspectCredentialPresence?.(id);
      if (presence?.status !== 'absent') throw new Error('Admin credential deletion could not be verified');
    }
    return invocationCredentials.delete(invocationCredentialKey(id)) || deleted;
  }

  /** Get workspace MCP OAuth credentials */
  async getWorkspaceOAuth(workspaceId: string): Promise<{
    accessToken: string;
    tokenType?: string;
    clientId?: string;
  } | null> {
    const cred = await this.get({ type: 'workspace_oauth', workspaceId });
    if (!cred) return null;
    return {
      accessToken: cred.value,
      tokenType: cred.tokenType,
      clientId: cred.clientId,
    };
  }

  /** Set workspace MCP OAuth credentials */
  async setWorkspaceOAuth(workspaceId: string, credentials: {
    accessToken: string;
    tokenType?: string;
    clientId?: string;
  }): Promise<void> {
    await this.set(
      { type: 'workspace_oauth', workspaceId },
      {
        value: credentials.accessToken,
        tokenType: credentials.tokenType,
        clientId: credentials.clientId,
      }
    );
  }

  /** Delete all credentials for a workspace (source credentials) */
  async deleteWorkspaceCredentials(workspaceId: string): Promise<void> {
    const allCreds = await this.list({ workspaceId });
    for (const cred of allCreds) {
      await this.delete(cred);
    }
  }

  // Note: OpenAI API key methods removed - Codex uses native ChatGPT OAuth flow

  // ============================================================
  // LLM Connection Credentials
  // ============================================================

  /**
   * Get API key for an LLM connection.
   * @param connectionSlug - The connection slug
   * @returns API key or null if not found
   */
  async getLlmApiKey(connectionSlug: string): Promise<string | null> {
    const cred = await this.get({ type: 'llm_api_key', connectionSlug });
    return cred?.value || null;
  }

  /**
   * Set API key for an LLM connection.
   * @param connectionSlug - The connection slug
   * @param apiKey - The API key to store
   */
  async setLlmApiKey(connectionSlug: string, apiKey: string): Promise<void> {
    await this.set({ type: 'llm_api_key', connectionSlug }, { value: apiKey });
  }

  /**
   * Delete API key for an LLM connection.
   * @param connectionSlug - The connection slug
   * @returns true if deleted, false if not found
   */
  async deleteLlmApiKey(connectionSlug: string): Promise<boolean> {
    return this.delete({ type: 'llm_api_key', connectionSlug });
  }

  /**
   * Get OAuth token for an LLM connection.
   * @param connectionSlug - The connection slug
   * @returns OAuth credentials or null if not found
   */
  async getLlmOAuth(connectionSlug: string): Promise<{
    accessToken: string;
    refreshToken?: string;
    expiresAt?: number;
    /** OIDC id_token (used by OpenAI/Codex) */
    idToken?: string;
    source?: 'native' | 'cli';
  } | null> {
    const cred = await this.get({ type: 'llm_oauth', connectionSlug });
    return this.toLlmOAuthCredentials(cred);
  }

  /** Re-read the shared OAuth generation while holding its refresh lease. */
  async getPersistedLlmOAuth(connectionSlug: string): Promise<{
    accessToken: string;
    refreshToken?: string;
    expiresAt?: number;
    idToken?: string;
    source?: 'native' | 'cli';
  } | null> {
    const cred = await this.getPersisted({ type: 'llm_oauth', connectionSlug });
    return this.toLlmOAuthCredentials(cred);
  }

  private toLlmOAuthCredentials(cred: StoredCredential | null): {
    accessToken: string;
    refreshToken?: string;
    expiresAt?: number;
    idToken?: string;
    source?: 'native' | 'cli';
  } | null {
    if (!cred) return null;
    return {
      accessToken: cred.value,
      refreshToken: cred.refreshToken,
      expiresAt: cred.expiresAt,
      idToken: cred.idToken,
      source: cred.source as 'native' | 'cli' | undefined,
    };
  }

  /**
   * Set OAuth token for an LLM connection.
   * @param connectionSlug - The connection slug
   * @param credentials - OAuth credentials to store
   */
  async setLlmOAuth(connectionSlug: string, credentials: {
    accessToken: string;
    refreshToken?: string;
    expiresAt?: number;
    /** OIDC id_token (used by OpenAI/Codex) */
    idToken?: string;
    source?: 'native' | 'cli';
  }): Promise<void> {
    await this.set({ type: 'llm_oauth', connectionSlug }, {
      value: credentials.accessToken,
      refreshToken: credentials.refreshToken,
      expiresAt: credentials.expiresAt,
      idToken: credentials.idToken,
      source: credentials.source,
    });
  }

  /**
   * Delete all credentials for an LLM connection.
   * @param connectionSlug - The connection slug
   */
  async deleteLlmCredentials(connectionSlug: string): Promise<void> {
    await this.delete({ type: 'llm_api_key', connectionSlug });
    await this.delete({ type: 'llm_oauth', connectionSlug });
    await this.delete({ type: 'llm_iam', connectionSlug });
    await this.delete({ type: 'llm_service_account', connectionSlug });
  }

  // ============================================================
  // IAM Credentials (AWS Bedrock)
  // ============================================================

  /**
   * Get IAM credentials for an LLM connection.
   * @param connectionSlug - The connection slug
   * @returns IAM credentials or null if not found
   */
  async getLlmIamCredentials(connectionSlug: string): Promise<{
    accessKeyId: string;
    secretAccessKey: string;
    region?: string;
    sessionToken?: string;
  } | null> {
    const cred = await this.get({ type: 'llm_iam', connectionSlug });
    if (!cred || !cred.awsAccessKeyId) return null;
    return {
      accessKeyId: cred.awsAccessKeyId,
      secretAccessKey: cred.value, // Secret key stored in value field
      region: cred.awsRegion,
      sessionToken: cred.awsSessionToken,
    };
  }

  /**
   * Set IAM credentials for an LLM connection.
   * @param connectionSlug - The connection slug
   * @param credentials - IAM credentials to store
   */
  async setLlmIamCredentials(connectionSlug: string, credentials: {
    accessKeyId: string;
    secretAccessKey: string;
    region?: string;
    sessionToken?: string;
  }): Promise<void> {
    await this.set({ type: 'llm_iam', connectionSlug }, {
      value: credentials.secretAccessKey, // Primary secret in value field
      awsAccessKeyId: credentials.accessKeyId,
      awsRegion: credentials.region,
      awsSessionToken: credentials.sessionToken,
    });
  }

  // ============================================================
  // Service Account Credentials (GCP Vertex)
  // ============================================================

  /**
   * Get service account credentials for an LLM connection.
   * @param connectionSlug - The connection slug
   * @returns Service account JSON and metadata or null if not found
   */
  async getLlmServiceAccount(connectionSlug: string): Promise<{
    serviceAccountJson: string;
    projectId?: string;
    region?: string;
    email?: string;
  } | null> {
    const cred = await this.get({ type: 'llm_service_account', connectionSlug });
    if (!cred) return null;
    return {
      serviceAccountJson: cred.value, // Full JSON stored in value field
      projectId: cred.gcpProjectId,
      region: cred.gcpRegion,
      email: cred.serviceAccountEmail,
    };
  }

  /**
   * Set service account credentials for an LLM connection.
   * @param connectionSlug - The connection slug
   * @param credentials - Service account credentials to store
   */
  async setLlmServiceAccount(connectionSlug: string, credentials: {
    serviceAccountJson: string;
    projectId?: string;
    region?: string;
    email?: string;
  }): Promise<void> {
    await this.set({ type: 'llm_service_account', connectionSlug }, {
      value: credentials.serviceAccountJson, // Full JSON in value field
      gcpProjectId: credentials.projectId,
      gcpRegion: credentials.region,
      serviceAccountEmail: credentials.email,
    });
  }

  // ============================================================
  // Unified Credential Checking
  // ============================================================

  /**
   * Check if an LLM connection has valid credentials.
   * Uses the new LlmAuthType system - routes by auth mechanism.
   *
   * @param connectionSlug - The connection slug
   * @param authType - The auth type to check
   * @param providerType - Optional provider type for OAuth routing
   * @returns true if credentials exist and are valid
   */
  async hasLlmCredentials(
    connectionSlug: string,
    authType: LlmAuthType,
    providerType?: LlmProviderType
  ): Promise<boolean> {
    switch (authType) {
      // No credentials needed
      case 'none':
      case 'environment':
        return true;

      // API key variants - all use the same storage
      case 'api_key':
      case 'api_key_with_endpoint':
      case 'bearer_token':
        return this.hasLlmApiKeyCredential(connectionSlug);

      // OAuth - browser flow
      case 'oauth':
        return this.hasLlmOAuthCredential(connectionSlug, providerType);

      // AWS IAM credentials
      case 'iam_credentials':
        return this.hasLlmIamCredential(connectionSlug);

      // GCP service account
      case 'service_account_file':
        return this.hasLlmServiceAccountCredential(connectionSlug);

      default:
        // Exhaustive check - TypeScript will error if we miss a case
        const _exhaustive: never = authType;
        return false;
    }
  }

  /**
   * Check if connection has valid API key credential.
   * @internal
   */
  private async hasLlmApiKeyCredential(connectionSlug: string): Promise<boolean> {
    const apiKey = await this.getLlmApiKey(connectionSlug);
    return !!apiKey;
  }

  /**
   * Check if connection has valid OAuth credential.
   * @internal
   */
  private async hasLlmOAuthCredential(
    connectionSlug: string,
    providerType?: LlmProviderType
  ): Promise<boolean> {
    const oauth = await this.getLlmOAuth(connectionSlug);
    if (!oauth) return false;

    // Check if expired
    if (oauth.expiresAt && this.isExpired({ value: oauth.accessToken, expiresAt: oauth.expiresAt })) {
      return !!oauth.refreshToken; // Can refresh
    }
    return true;
  }

  /**
   * Check if connection has valid IAM credential.
   * @internal
   */
  private async hasLlmIamCredential(connectionSlug: string): Promise<boolean> {
    const cred = await this.getLlmIamCredentials(connectionSlug);
    return !!cred?.accessKeyId && !!cred?.secretAccessKey;
  }

  /**
   * Check if connection has valid service account credential.
   * @internal
   */
  private async hasLlmServiceAccountCredential(connectionSlug: string): Promise<boolean> {
    const cred = await this.getLlmServiceAccount(connectionSlug);
    return !!cred?.serviceAccountJson;
  }

  /**
   * Check if a credential is expired (with 5-minute buffer).
   *
   * If expiresAt is not set:
   * - OAuth tokens (have refreshToken): treated as expired to force refresh attempt
   * - API keys (no refreshToken): treated as never expiring
   *
   * This prevents OAuth tokens from being treated as valid forever when
   * the provider doesn't return expires_in in the token response.
   */
  isExpired(credential: StoredCredential): boolean {
    if (credential.expiresAt) {
      // Consider expired if within 5 minutes of expiry
      return Date.now() > credential.expiresAt - 5 * 60 * 1000;
    }

    // No expiresAt set - behavior depends on credential type
    if (credential.refreshToken) {
      // OAuth token without expiry - treat as expired to force refresh
      // This is safer than assuming it's valid forever
      debug('[CredentialManager] OAuth token missing expiresAt - treating as expired');
      return true;
    }

    // API key without expiry - these typically don't expire
    return false;
  }

  // ============================================================
  // Health Check
  // ============================================================

  /**
   * Check the health of the credential store.
   *
   * This validates:
   * 1. The credential file can be read and decrypted (if it exists)
   * 2. The default LLM connection has valid credentials
   *
   * Use this on app startup to detect issues before users hit cryptic errors.
   *
   * @returns Health status with any issues found
   */
  async checkHealth(): Promise<CredentialHealthStatus> {
    const issues: CredentialHealthIssue[] = [];

    try {
      await this.ensureInitialized();

      // 1. A store that exists but cannot be read or decrypted never throws
      //    from list() — it yields an empty list — so the file has to be
      //    inspected explicitly. POO-225 OBS-REC-02: the login page offers
      //    backup-and-reset for exactly this state.
      const store = await this.inspectStore();
      if (store.status === 'unreadable') {
        issues.push({
          type: 'store_unreadable',
          message: store.reason,
        });
        return { healthy: false, issues };
      }

      // 2. Try to list credentials - this triggers decryption
      // A backend other than the file store may still throw here
      await this.list({});

    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      const lowerMsg = errorMsg.toLowerCase();

      // Detect decryption failures (usually means machine migration)
      if (lowerMsg.includes('decrypt') || lowerMsg.includes('cipher') || lowerMsg.includes('authentication tag')) {
        issues.push({
          type: 'decryption_failed',
          message: 'Credentials from another machine detected. Please re-authenticate.',
          error: errorMsg,
        });
      } else if (lowerMsg.includes('json') || lowerMsg.includes('parse') || lowerMsg.includes('unexpected')) {
        issues.push({
          type: 'file_corrupted',
          message: 'Credential file is corrupted. Please re-authenticate.',
          error: errorMsg,
        });
      } else {
        // Unknown error - treat as corruption
        issues.push({
          type: 'file_corrupted',
          message: 'Failed to read credentials. Please re-authenticate.',
          error: errorMsg,
        });
      }

      return { healthy: false, issues };
    }

    // 3. Check if default connection has credentials
    // Import lazily to avoid circular dependency
    try {
      const { getDefaultLlmConnection, getLlmConnection } = await import('../config/storage.ts');
      const defaultSlug = getDefaultLlmConnection();

      if (defaultSlug) {
        const connection = getLlmConnection(defaultSlug);
        if (connection && connection.authType !== 'none' && connection.authType !== 'environment') {
          const hasCredentials = await this.hasLlmCredentials(
            defaultSlug,
            connection.authType,
            connection.providerType
          );
          if (!hasCredentials) {
            issues.push({
              type: 'no_default_credentials',
              message: `No credentials found for default connection "${connection.name}".`,
            });
          }
        }
      }
    } catch (configError) {
      // Config not yet initialized - skip this check
      debug('[CredentialManager] Skipping default connection check - config not available');
    }

    return {
      healthy: issues.length === 0,
      issues,
    };
  }
}

// Singleton instance
let manager: CredentialManager | null = null;

export function getCredentialManager(): CredentialManager {
  if (!manager) {
    manager = new CredentialManager();
  }
  return manager;
}
