import { createServer, type Server } from 'http';
import { URL } from 'url';
import { randomBytes, createHash } from 'crypto';
import { openUrl } from '../utils/open-url.ts';
import { generateCallbackPage } from './callback-page.ts';
import { type OAuthSessionContext, buildOAuthDeeplinkUrl } from './types.ts';
import type { PreparedOAuthFlow, OAuthExchangeParams, OAuthExchangeResult } from './oauth-flow-types.ts';

export interface OAuthConfig {
  mcpUrl: string; // Full MCP URL including path (e.g., https://mcp.polo.ai/my/mcp)
  /**
   * POO-635 card B (评审修订 9): the client_name sent during DYNAMIC
   * registration. Absent → the module default (CLIENT_NAME) — every existing
   * constructor is untouched; the tool-connector flow passes 'Polo AI'
   * explicitly (card E's operations registry).
   */
  clientName?: string;
}

export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  tokenType: string;
}

export interface OAuthCallbacks {
  onStatus: (message: string) => void;
  onError: (error: string) => void;
}

/**
 * POO-639 D2 review (P2-1): a TYPED token-refresh failure carrying the token
 * endpoint's HTTP status and body — same shape idea as
 * McpClientRegistrationError below. The session-side removal policy
 * (connectors/tool-sources.ts) must distinguish an EXPLICIT refusal (4xx /
 * invalid_grant body) from a network outage or a 5xx and only removes an
 * expired seat on the former; a plain Error would make every refusal look
 * like an outage.
 */
export class McpTokenRefreshError extends Error {
  status?: number;
  body?: string;

  constructor(message: string, status?: number, body?: string) {
    super(message);
    this.name = 'McpTokenRefreshError';
    this.status = status;
    this.body = body;
  }
}

// Port range for OAuth callback server - tries ports sequentially until one is available
const CALLBACK_PORT_START = 8914;
const CALLBACK_PORT_END = 8924;
const CALLBACK_PATH = '/oauth/callback';
const CLIENT_NAME = 'Claude Code (Polo AI)';
/**
 * The canonical cancel message. tool-connector-flow.ts matches it literally
 * to tell a USER cancel (no failure push) from a chain failure — keep both
 * sides in sync if this ever changes.
 */
const OAUTH_CANCELLED_MESSAGE = 'OAuth flow cancelled';

// Generate PKCE code verifier and challenge
function generatePKCE(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

// Generate random state for CSRF protection
function generateState(): string {
  return randomBytes(16).toString('hex');
}

export class PoloOAuth {
  private config: OAuthConfig;
  private server: Server | null = null;
  private callbacks: OAuthCallbacks;
  private sessionContext?: OAuthSessionContext;
  /**
   * POO-635 card B (评审修订 5): the pending callback's rejector and the
   * 5-minute watchdog, hoisted from startCallbackServer's locals to instance
   * fields so cancel() can settle BOTH — otherwise a cancelled flow leaves
   * authenticate() awaiting a promise nobody will ever settle.
   */
  private rejectPendingCode?: (error: Error) => void;
  private callbackTimeout?: ReturnType<typeof setTimeout>;
  /**
   * POO-637 评审修复 P1-1: set the moment cancel() lands. Before this flag a
   * cancel during the DISCOVERY phase was silently swallowed — rejectPendingCode
   * /callbackTimeout only exist once startCallbackServer runs, so a cancel
   * that arrived while the metadata HEAD/GET/POST probes (each with its own
   * 5s timeout) were still in flight let the flow sail on: browser opened,
   * callback port bound, for a caller that had already given up. Every
   * await-scan checkpoint in authenticate() reads this flag.
   */
  private cancelled = false;

  constructor(config: OAuthConfig, callbacks: OAuthCallbacks, sessionContext?: OAuthSessionContext) {
    this.config = config;
    this.callbacks = callbacks;
    this.sessionContext = sessionContext;
  }

  /**
   * POO-637 评审修复 P1-1: fail the flow with the canonical cancel message
   * when a cancel landed before/during the current phase. Used at the
   * checkpoints BEFORE the callback server exists (discovery).
   */
  private throwIfCancelled(): void {
    if (this.cancelled) throw new Error(OAUTH_CANCELLED_MESSAGE);
  }

  /**
   * Same check for the checkpoints AFTER the callback server is up — the
   * server (and its 5-minute watchdog) must come down too, or it stays bound
   * and the orphaned watchdog later rejects a codePromise nobody handles
   * (unhandledRejection).
   */
  private throwIfCancelledAfterServerStart(): void {
    if (this.cancelled) {
      this.abortFlow();
      throw new Error(OAUTH_CANCELLED_MESSAGE);
    }
  }

  /**
   * POO-637 评审修复 P3-1: tear the whole live flow down — server closed AND
   * the watchdog cleared AND the pending rejector dropped (without rejecting:
   * a rejection of the now-unawaited codePromise would itself be an unhandled
   * rejection). Every post-serverStart failure/cancel exit rides this.
   */
  private abortFlow(): void {
    if (this.callbackTimeout !== undefined) {
      clearTimeout(this.callbackTimeout);
      this.callbackTimeout = undefined;
    }
    this.rejectPendingCode = undefined;
    this.stopServer();
  }

  // Get OAuth server metadata using progressive discovery
  private async getServerMetadata(): Promise<OAuthMetadata> {
    const metadata = await discoverOAuthMetadata(
      this.config.mcpUrl,
      (msg) => this.callbacks.onStatus(msg)
    );

    if (!metadata) {
      throw new Error(`No OAuth metadata found for ${this.config.mcpUrl}`);
    }

    return metadata;
  }

  // Register OAuth client dynamically
  private async registerClient(registrationEndpoint: string, port: number): Promise<{
    client_id: string;
    client_secret?: string;
  }> {
    const redirectUri = `http://localhost:${port}${CALLBACK_PATH}`;

    const response = await fetch(registrationEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: this.config.clientName ?? CLIENT_NAME,
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none', // Public client
      }),
    });

    if (!response.ok) {
      const error = await response.text();
      // POO-635 card B (评审修订 4): a TYPED error carrying the HTTP status —
      // the authenticate() fallback ladder checks 401/403 on exactly this
      // type; a plain Error would make the fallback unreachable.
      throw new McpClientRegistrationError(`Failed to register OAuth client: ${error}`, response.status);
    }

    return response.json() as Promise<{
      client_id: string;
      client_secret?: string;
    }>;
  }

  // Exchange authorization code for tokens
  private async exchangeCodeForTokens(
    tokenEndpoint: string,
    code: string,
    codeVerifier: string,
    clientId: string,
    port: number
  ): Promise<OAuthTokens> {
    const redirectUri = `http://localhost:${port}${CALLBACK_PATH}`;

    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: codeVerifier,
    });

    const response = await fetch(tokenEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Failed to exchange code for tokens: ${error}`);
    }

    const data = await response.json() as {
      access_token: string;
      refresh_token?: string;
      expires_in?: number;
      token_type?: string;
    };

    // Default to 3600s (1 hour) if server doesn't return expires_in.
    // Most OAuth access tokens expire in 1 hour per RFC 6749.
    // Without this, tokens with no expiresAt are never detected as needing refresh.
    const expiresIn = data.expires_in ?? 3600;

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: Date.now() + expiresIn * 1000,
      tokenType: data.token_type || 'Bearer',
    };
  }

  // Refresh access token
  async refreshAccessToken(
    refreshToken: string,
    clientId: string
  ): Promise<OAuthTokens> {
    const metadata = await this.getServerMetadata();

    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
    });

    const response = await fetch(metadata.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });

    if (!response.ok) {
      // POO-639 D2 review (P2-1): the status and body ride the error so the
      // session-side policy can tell an explicit refusal (4xx / invalid_grant)
      // from an outage (5xx / network) — see McpTokenRefreshError.
      const body = await response.text();
      throw new McpTokenRefreshError(`Failed to refresh token: ${body}`, response.status, body);
    }

    const data = await response.json() as {
      access_token: string;
      refresh_token?: string;
      expires_in?: number;
      token_type?: string;
    };

    const expiresIn = data.expires_in ?? 3600;

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token || refreshToken,
      expiresAt: Date.now() + expiresIn * 1000,
      tokenType: data.token_type || 'Bearer',
    };
  }

  // Check if the MCP server requires OAuth
  async checkAuthRequired(): Promise<boolean> {
    this.callbacks.onStatus('Checking if authentication is required...');

    try {
      const metadata = await discoverOAuthMetadata(
        this.config.mcpUrl,
        (msg) => this.callbacks.onStatus(msg)
      );

      if (metadata) {
        this.callbacks.onStatus('OAuth required - server has OAuth metadata');
        return true;
      }

      // No metadata found at any candidate URL
      this.callbacks.onStatus('No OAuth metadata found - server may be public');
      return false;
    } catch (error) {
      this.callbacks.onStatus('Could not reach OAuth metadata - assuming public');
      return false;
    }
  }

  // Start the OAuth flow. POO-635 card B: `options.clientId` (a DECLARED
  // static client from the package declaration) overrides dynamic
  // registration entirely.
  async authenticate(options?: { clientId?: string }): Promise<{ tokens: OAuthTokens; clientId: string }> {
    this.callbacks.onStatus('Fetching OAuth server configuration...');

    // 1. Get server metadata — no port dependency
    let metadata;
    try {
      metadata = await this.getServerMetadata();
      this.callbacks.onStatus(`Found OAuth endpoints at ${this.config.mcpUrl}`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Unknown error';
      this.callbacks.onStatus(`Failed to get OAuth metadata: ${msg}`);
      throw error;
    }
    // POO-637 评审修复 P1-1 (发现后查一次): the discovery leg (RFC 9728
    // HEAD/GET/POST + the RFC 8414 candidates, each fetch with its own 5s
    // timeout) can stretch tens of seconds — a cancel that landed mid-scan
    // must end the flow HERE instead of silently opening a browser.
    this.throwIfCancelled();

    // 2. Generate PKCE and state — no dependencies
    const pkce = generatePKCE();
    const state = generateState();
    this.callbacks.onStatus('Generated PKCE challenge and state');

    // 3. Start callback server — binds directly with retry, returns the bound port.
    //    This must happen before client registration because the redirect_uri
    //    includes the port, and we need the *actually bound* port (not a checked-
    //    then-released one) to avoid a TOCTOU race condition.
    this.callbacks.onStatus('Starting callback server...');
    let port: number;
    let codePromise: Promise<string>;
    try {
      const server = await this.startCallbackServer(state);
      port = server.port;
      codePromise = server.codePromise;
      this.callbacks.onStatus(`Callback server listening on port ${port}`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Unknown error';
      this.callbacks.onStatus(`Failed to start callback server: ${msg}`);
      throw error;
    }
    // POO-637 评审修复 P1-1 (绑定竞态兜底): startCallbackServer returned
    // AFTER a cancel slipped in during its bind awaits — without this check
    // the just-bound server would stay up for the watchdog's full 5 minutes.
    // Stop it, then fail the flow.
    this.throwIfCancelledAfterServerStart();

    // 4. Resolve the client id. Order (POO-635 card B): a DECLARED static
    //    clientId (options) skips registration entirely; otherwise dynamic
    //    registration when the endpoint exists — with the 401/403 fallback to
    //    the default public client (评审修订 4, mirrors prepareMcpOAuth's
    //    shouldFallbackToDefaultMcpClient ladder); otherwise the default.
    let clientId: string;
    if (options?.clientId) {
      clientId = options.clientId;
      this.callbacks.onStatus(`Using declared client ID: ${clientId}`);
    } else if (metadata.registration_endpoint) {
      this.callbacks.onStatus(`Registering client at ${metadata.registration_endpoint}...`);
      try {
        const client = await this.registerClient(metadata.registration_endpoint, port);
        clientId = client.client_id;
        this.callbacks.onStatus(`Registered as client: ${clientId}`);
      } catch (error) {
        if (shouldFallbackToDefaultMcpClient(error)) {
          // Dynamic client registration can be intentionally gated by
          // providers (401/403 for unapproved clients) — fall back to the
          // default public client and PROCEED (the callback server stays up).
          clientId = 'polo-ai';
          this.callbacks.onStatus('Client registration gated — using default client ID: polo-ai');
        } else {
          // Clean up the callback server if registration fails.
          // POO-637 评审修复 P3-1: abortFlow ALSO clears the 5-minute
          // watchdog and drops the pending rejector — a bare stopServer left
          // the watchdog armed, and when it fired it rejected a codePromise
          // nobody awaits anymore (unhandledRejection hazard).
          this.abortFlow();
          const msg = error instanceof Error ? error.message : 'Unknown error';
          this.callbacks.onStatus(`Client registration failed: ${msg}`);
          throw error;
        }
      }
    } else {
      // Use a default client ID for public clients
      clientId = 'polo-ai';
      this.callbacks.onStatus(`Using default client ID: ${clientId}`);
    }
    // POO-637 评审修复 P1-1 (注册后查一次): registration is another network
    // stretch — a cancel landing during it must take the server down.
    this.throwIfCancelledAfterServerStart();

    // 5. Build authorization URL
    const redirectUri = `http://localhost:${port}${CALLBACK_PATH}`;
    const authUrl = new URL(metadata.authorization_endpoint);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('code_challenge', pkce.challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');

    // 6. Open browser for authorization
    // POO-637 评审修复 P1-1 (openUrl 前查一次): the LAST gate — a cancel that
    // lands after registration must not open a browser nobody will dismiss.
    this.throwIfCancelledAfterServerStart();
    this.callbacks.onStatus('Opening browser for authorization...');
    await openUrl(authUrl.toString());

    // 7. Wait for the authorization code
    this.callbacks.onStatus('Waiting for you to authorize in browser...');
    const authCode = await codePromise;
    this.callbacks.onStatus('Authorization code received!');

    // 8. Exchange code for tokens
    this.callbacks.onStatus('Exchanging authorization code for tokens...');
    const tokens = await this.exchangeCodeForTokens(
      metadata.token_endpoint,
      authCode,
      pkce.verifier,
      clientId,
      port
    );
    this.callbacks.onStatus('Tokens received successfully!');

    return { tokens, clientId };
  }

  /**
   * Start the OAuth callback server by binding directly to a port in the range
   * CALLBACK_PORT_START .. CALLBACK_PORT_END.
   *
   * Eliminates the TOCTOU race condition: the port returned is the port the
   * server is actually listening on — there is no gap between checking and
   * binding. On EADDRINUSE the candidate server is closed and the next port
   * is tried.
   *
   * Returns immediately once the server is bound, with a `codePromise` that
   * resolves when the OAuth callback delivers the authorization code.
   */
  private async startCallbackServer(
    expectedState: string
  ): Promise<{ port: number; codePromise: Promise<string> }> {
    // Set up the deferred code promise — resolved/rejected by the request handler
    let resolveCode: (code: string) => void;
    let rejectCodeRaw: (error: Error) => void;
    const codePromise = new Promise<string>((resolve, reject) => {
      resolveCode = resolve;
      rejectCodeRaw = reject;
    });
    // POO-637 评审修复 P1-1: swallow the no-handler window — a cancel during
    // the bind awaits (or any checkpoint exit) can reject this promise before
    // authenticate()'s step-7 await is ever reached. The await still sees the
    // rejection; this only prevents an unhandledRejection when the flow exits
    // early (same discipline as the connect watchdog in mcp/validation.ts).
    codePromise.catch(() => {});

    const timeout = setTimeout(() => {
      this.stopServer();
      rejectCode(new Error('OAuth timeout - no callback received'));
    }, 300000); // 5 minute timeout

    // POO-635 card B (评审修订 5): hoist the watchdog and the pending-code
    // rejector onto the instance so cancel() can settle a LIVE flow. The
    // wrapper self-clears both fields, so every existing reject path (the
    // timeout, error/state/no-code callbacks, server errors) leaves no
    // dangling rejector behind — a settled flow can never be rejected twice.
    this.callbackTimeout = timeout;
    let rejectCode: (error: Error) => void;
    rejectCode = (error: Error) => {
      clearTimeout(timeout);
      this.callbackTimeout = undefined;
      this.rejectPendingCode = undefined;
      rejectCodeRaw(error);
    };
    this.rejectPendingCode = rejectCode;

    // Try binding on each candidate port in the range
    for (let port = CALLBACK_PORT_START; port <= CALLBACK_PORT_END; port++) {
      const candidate = createServer((req, res) => {
        const url = new URL(req.url || '/', `http://localhost:${port}`);

        if (url.pathname === CALLBACK_PATH) {
          const code = url.searchParams.get('code');
          const state = url.searchParams.get('state');
          const error = url.searchParams.get('error');

          if (error) {
            res.writeHead(400, { 'Content-Type': 'text/html' });
            res.end(generateCallbackPage({
              title: 'Authorization Failed',
              isSuccess: false,
              errorDetail: error,
            }));
            clearTimeout(timeout);
            this.stopServer();
            rejectCode(new Error(`OAuth error: ${error}`));
            return;
          }

          if (state !== expectedState) {
            res.writeHead(400, { 'Content-Type': 'text/html' });
            res.end(generateCallbackPage({
              title: 'Security Error',
              isSuccess: false,
              errorDetail: 'State mismatch - possible CSRF attack.',
            }));
            clearTimeout(timeout);
            this.stopServer();
            rejectCode(new Error('OAuth state mismatch'));
            return;
          }

          if (!code) {
            res.writeHead(400, { 'Content-Type': 'text/html' });
            res.end(generateCallbackPage({
              title: 'Authorization Failed',
              isSuccess: false,
              errorDetail: 'No authorization code received.',
            }));
            clearTimeout(timeout);
            this.stopServer();
            rejectCode(new Error('No authorization code'));
            return;
          }

          // Success!
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end(generateCallbackPage({
            title: 'Authorization Successful',
            isSuccess: true,
            deeplinkUrl: buildOAuthDeeplinkUrl(this.sessionContext),
          }));

          clearTimeout(timeout);
          this.callbackTimeout = undefined;
          this.rejectPendingCode = undefined;
          this.stopServer();
          resolveCode(code);
        } else {
          res.writeHead(404);
          res.end('Not found');
        }
      });

      try {
        await new Promise<void>((resolve, reject) => {
          candidate.once('error', reject);
          candidate.listen(port, 'localhost', () => {
            candidate.removeListener('error', reject);
            resolve();
          });
        });
      } catch (err: unknown) {
        // Port in use — close the candidate and try the next one
        candidate.close();
        // POO-637 评审修复 P1-1 (窄竞态): cancel() ran while the bind await
        // was in flight — codePromise is already rejected and cancel's
        // stopServer was a no-op (this.server was still null). Stop trying
        // ports and surface the cancellation instead of binding a server for
        // a dead flow.
        if (this.cancelled) {
          this.abortFlow();
          throw new Error(OAUTH_CANCELLED_MESSAGE);
        }
        const isAddressInUse =
          err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
        if (!isAddressInUse) {
          // Unexpected error — clean up and propagate
          clearTimeout(timeout);
          this.callbackTimeout = undefined;
          this.rejectPendingCode = undefined;
          throw err instanceof Error ? err : new Error(String(err));
        }
      }

      // Bind succeeded.
      // POO-637 评审修复 P1-1 (窄竞态): cancel() slipped in while the bind
      // await was in flight — the candidate JUST bound, but the flow it was
      // bound for is already dead. Close it (so the port doesn't stay held
      // for the watchdog's full 5 minutes), tear the flow down, and fail.
      if (this.cancelled) {
        candidate.close();
        this.abortFlow();
        throw new Error(OAUTH_CANCELLED_MESSAGE);
      }

      // Keep this server
      this.server = candidate;
      this.server.on('error', (err) => {
        clearTimeout(timeout);
        rejectCode(new Error(`Callback server error: ${err.message}`));
      });
      return { port, codePromise };
    }

    // All ports exhausted
    clearTimeout(timeout);
    this.callbackTimeout = undefined;
    this.rejectPendingCode = undefined;
    throw new Error(
      `All OAuth callback ports (${CALLBACK_PORT_START}-${CALLBACK_PORT_END}) are in use. Please restart the application.`
    );
  }

  private stopServer(): void {
    if (this.server) {
      this.server.close();
      this.server = null;
    }
  }

  // Cancel the OAuth flow. POO-635 card B (评审修订 5): a cancel must settle
  // the LIVE flow — stop the server AND reject the outstanding code promise
  // (clearing the 5-minute watchdog), so authenticate() fails fast with
  // 'OAuth flow cancelled' instead of hanging forever after a cancel.
  // POO-637 评审修复 P1-1: the flow ALSO arms a phase-independent
  // `cancelled` flag, so a cancel landing BEFORE the callback server exists
  // (mid-discovery) is honored at authenticate()'s checkpoints instead of
  // being silently swallowed until the browser opens.
  cancel(): void {
    this.cancelled = true;
    this.stopServer();
    if (this.callbackTimeout !== undefined) {
      clearTimeout(this.callbackTimeout);
      this.callbackTimeout = undefined;
    }
    const reject = this.rejectPendingCode;
    this.rejectPendingCode = undefined;
    reject?.(new Error(OAUTH_CANCELLED_MESSAGE));
  }
}

/**
 * Register an MCP OAuth client dynamically.
 * Extracted from PoloOAuth.registerClient for reuse in prepareMcpOAuth.
 */
class McpClientRegistrationError extends Error {
  status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'McpClientRegistrationError';
    this.status = status;
  }
}

function shouldFallbackToDefaultMcpClient(error: unknown): boolean {
  return error instanceof McpClientRegistrationError && (error.status === 401 || error.status === 403);
}

async function registerMcpOAuthClient(
  registrationEndpoint: string,
  redirectUri: string
): Promise<{ client_id: string; client_secret?: string }> {
  let response: Response;
  try {
    response = await fetch(registrationEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: CLIENT_NAME,
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    throw new McpClientRegistrationError(`Failed to register OAuth client: ${message}`);
  }

  if (!response.ok) {
    const error = await response.text();
    throw new McpClientRegistrationError(`Failed to register OAuth client: ${error}`, response.status);
  }

  return response.json() as Promise<{ client_id: string; client_secret?: string }>;
}

/**
 * Exchange an MCP authorization code for tokens (standalone, no class instance needed).
 */
async function exchangeMcpCodeForTokens(
  tokenEndpoint: string,
  code: string,
  codeVerifier: string,
  clientId: string,
  redirectUri: string
): Promise<OAuthTokens> {
  const params = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    client_id: clientId,
    code_verifier: codeVerifier,
  });

  const response = await fetch(tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Failed to exchange code for tokens: ${error}`);
  }

  const data = await response.json() as {
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
    token_type?: string;
  };

  const expiresIn = data.expires_in ?? 3600;

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + expiresIn * 1000,
    tokenType: data.token_type || 'Bearer',
  };
}

/**
 * Prepare an MCP OAuth flow without starting a callback server or opening a browser.
 *
 * Performs metadata discovery, PKCE generation, optional client registration,
 * and auth URL construction. Accepts either callbackPort (Electron) or
 * callbackUrl (WebUI) to construct the redirect URI.
 */
export async function prepareMcpOAuth(
  mcpUrl: string,
  options: { callbackPort?: number; callbackUrl?: string },
): Promise<PreparedOAuthFlow> {
  const metadata = await discoverOAuthMetadata(mcpUrl);
  if (!metadata) {
    throw new Error(`No OAuth metadata found for ${mcpUrl}`);
  }

  const pkce = generatePKCE();
  const state = generateState();
  const redirectUri = options.callbackUrl
    ?? `http://localhost:${options.callbackPort}${CALLBACK_PATH}`;

  let clientId: string;
  let clientSecret: string | undefined;
  if (metadata.registration_endpoint) {
    try {
      const client = await registerMcpOAuthClient(metadata.registration_endpoint, redirectUri);
      clientId = client.client_id;
      clientSecret = client.client_secret;
    } catch (error) {
      if (!shouldFallbackToDefaultMcpClient(error)) {
        throw error;
      }

      // Dynamic client registration can be intentionally gated by providers
      // (for example returning 403 for unapproved clients). In that case,
      // fall back to a default client ID and proceed with the flow.
      clientId = 'polo-ai';
    }
  } else {
    clientId = 'polo-ai';
  }

  const authUrl = new URL(metadata.authorization_endpoint);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', clientId);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('code_challenge', pkce.challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');

  return {
    authUrl: authUrl.toString(),
    state,
    codeVerifier: pkce.verifier,
    tokenEndpoint: metadata.token_endpoint,
    clientId,
    clientSecret,
    redirectUri,
    provider: 'mcp',
  };
}

/**
 * Exchange an MCP authorization code for tokens (server-side).
 */
export async function exchangeMcpOAuth(params: OAuthExchangeParams): Promise<OAuthExchangeResult> {
  try {
    const tokens = await exchangeMcpCodeForTokens(
      params.tokenEndpoint,
      params.code,
      params.codeVerifier,
      params.clientId,
      params.redirectUri
    );

    return {
      success: true,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      oauthClientId: params.clientId,
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'MCP OAuth exchange failed',
    };
  }
}

/**
 * Extract the origin (scheme + host + port) from an MCP URL.
 * This is the base URL for OAuth discovery per RFC 8414.
 */
export function getMcpBaseUrl(mcpUrl: string): string {
  try {
    return new URL(mcpUrl).origin;
  } catch {
    // If URL parsing fails, return as-is and let caller handle it
    return mcpUrl;
  }
}

export interface OAuthMetadata {
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
}

/**
 * Try to fetch OAuth authorization server metadata from a specific URL.
 * Returns the metadata if successful, null if not found or error.
 */
async function tryFetchAuthServerMetadata(
  url: string,
  onLog?: (message: string) => void
): Promise<OAuthMetadata | null> {
  try {
    onLog?.(`  Trying: ${url}`);
    const response = await fetch(url);
    if (response.ok) {
      const data = await response.json() as OAuthMetadata;
      if (data.authorization_endpoint && data.token_endpoint) {
        onLog?.(`  ✓ Found OAuth metadata at ${url}`);
        return data;
      }
      onLog?.(`  ✗ Invalid metadata at ${url} (missing required fields)`);
    } else {
      onLog?.(`  ✗ ${response.status} at ${url}`);
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    onLog?.(`  ✗ Error fetching ${url}: ${msg}`);
  }
  return null;
}

/**
 * Protected resource metadata per RFC 9728
 */
interface ProtectedResourceMetadata {
  resource: string;
  authorization_servers?: string[];
}

/** Default timeout for OAuth discovery requests (5 seconds) */
const DISCOVERY_TIMEOUT_MS = 5000;

/**
 * Check if a URL is safe to fetch (SSRF protection).
 * Rejects private IPs, localhost, and non-HTTPS URLs.
 */
function isUrlSafeToFetch(urlString: string): { safe: boolean; reason?: string } {
  let url: URL;
  try {
    url = new URL(urlString);
  } catch {
    return { safe: false, reason: 'Invalid URL' };
  }

  // Must be HTTPS (allow HTTP only for localhost in dev)
  if (url.protocol !== 'https:') {
    return { safe: false, reason: 'URL must use HTTPS' };
  }

  // Check hostname for private IP ranges
  const hostname = url.hostname.toLowerCase();

  // Block localhost variants
  if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') {
    return { safe: false, reason: 'Localhost not allowed' };
  }

  // Block private IP ranges (basic check - covers most cases)
  // This catches: 10.x.x.x, 172.16-31.x.x, 192.168.x.x, 169.254.x.x
  const ipMatch = hostname.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (ipMatch) {
    const a = Number(ipMatch[1]);
    const b = Number(ipMatch[2]);
    if (
      a === 0 ||                             // 0.0.0.0/8
      a === 10 ||                           // 10.0.0.0/8
      a === 127 ||                          // 127.0.0.0/8
      (a === 172 && b >= 16 && b <= 31) ||  // 172.16.0.0/12
      (a === 192 && b === 168) ||           // 192.168.0.0/16
      (a === 169 && b === 254)              // 169.254.0.0/16 (link-local/AWS metadata)
    ) {
      return { safe: false, reason: 'Private IP range not allowed' };
    }
  }

  return { safe: true };
}

/**
 * Type guard for ProtectedResourceMetadata
 */
function isProtectedResourceMetadata(data: unknown): data is ProtectedResourceMetadata {
  if (typeof data !== 'object' || data === null) return false;
  const obj = data as Record<string, unknown>;

  // resource is required
  if (typeof obj.resource !== 'string') return false;

  // authorization_servers is optional but must be string array if present
  if (obj.authorization_servers !== undefined) {
    if (!Array.isArray(obj.authorization_servers)) return false;
    if (!obj.authorization_servers.every(s => typeof s === 'string')) return false;
  }

  return true;
}

/**
 * Fetch with timeout using AbortController
 */
async function fetchWithTimeout(
  url: string,
  options: RequestInit = {},
  timeoutMs: number = DISCOVERY_TIMEOUT_MS
): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    return response;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Normalize URL by removing trailing slash
 */
function normalizeUrl(url: string): string {
  return url.endsWith('/') ? url.slice(0, -1) : url;
}

/**
 * Parse the resource_metadata URL from a WWW-Authenticate header.
 * Example header: Bearer error="invalid_token", resource_metadata="https://example.com/.well-known/oauth-protected-resource/path"
 * Supports both double and single quoted values per RFC 7235.
 */
function parseResourceMetadataFromHeader(wwwAuthenticate: string | null): string | null {
  if (!wwwAuthenticate) return null;

  // Look for resource_metadata="..." or resource_metadata='...' in the header
  // Also handles optional spaces around the equals sign
  const match = wwwAuthenticate.match(/resource_metadata\s*=\s*["']([^"']+)["']/);
  return match?.[1] ?? null;
}

/**
 * Fetch protected resource metadata and return the authorization server URL.
 * Per RFC 9728, the protected resource metadata contains authorization_servers array.
 */
async function fetchProtectedResourceMetadata(
  metadataUrl: string,
  onLog?: (message: string) => void
): Promise<string | null> {
  // SSRF protection: validate URL before fetching
  const urlCheck = isUrlSafeToFetch(metadataUrl);
  if (!urlCheck.safe) {
    onLog?.(`  ✗ Unsafe URL rejected: ${urlCheck.reason}`);
    return null;
  }

  try {
    onLog?.(`  Fetching protected resource metadata...`);
    const response = await fetchWithTimeout(metadataUrl);
    if (!response.ok) {
      onLog?.(`  ✗ ${response.status} at metadata endpoint`);
      return null;
    }

    const data: unknown = await response.json();

    // Type guard validation
    if (!isProtectedResourceMetadata(data)) {
      onLog?.(`  ✗ Invalid protected resource metadata format`);
      return null;
    }

    // Check for non-empty authorization_servers array
    if (!data.authorization_servers?.length) {
      onLog?.(`  ✗ No authorization_servers in protected resource metadata`);
      return null;
    }

    const authServer = data.authorization_servers[0]!;

    // Validate the auth server URL too
    const authServerCheck = isUrlSafeToFetch(authServer);
    if (!authServerCheck.safe) {
      onLog?.(`  ✗ Unsafe authorization server URL rejected: ${authServerCheck.reason}`);
      return null;
    }

    onLog?.(`  ✓ Found authorization server`);
    return authServer;
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      onLog?.(`  ✗ Request timeout fetching protected resource metadata`);
    } else {
      const msg = error instanceof Error ? error.message : String(error);
      onLog?.(`  ✗ Error fetching protected resource metadata: ${msg}`);
    }
    return null;
  }
}

/**
 * Try to discover OAuth metadata via RFC 9728 flow:
 * 1. Make a request to the MCP endpoint to get 401 with WWW-Authenticate header
 * 2. Parse resource_metadata URL from the header
 * 3. Fetch protected resource metadata
 * 4. Get authorization server URL and fetch its metadata
 */
async function discoverViaProtectedResource(
  mcpUrl: string,
  onLog?: (message: string) => void
): Promise<OAuthMetadata | null> {
  try {
    onLog?.(`  Trying RFC 9728 protected resource discovery...`);

    // Make a request to the MCP endpoint to trigger 401
    // Try HEAD first, fall back to GET, then POST (Streamable HTTP servers only accept POST)
    let response: Response;
    try {
      response = await fetchWithTimeout(mcpUrl, { method: 'HEAD' });
      // Some servers don't support HEAD, fall back to GET
      if (response.status === 405) {
        onLog?.(`  HEAD not supported, trying GET...`);
        response = await fetchWithTimeout(mcpUrl, { method: 'GET' });
      }
      // Streamable HTTP MCP servers only accept POST.
      // POST is not a safe HTTP method, but this is acceptable here:
      // 1. We only proceed if the response is 401 (all other statuses are ignored)
      // 2. The endpoint is user-configured and trusted by design
      // 3. The body '{}' is a no-op for JSON-RPC servers (missing required fields)
      if (response.status === 405) {
        onLog?.(`  GET not supported, trying POST...`);
        response = await fetchWithTimeout(mcpUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        onLog?.(`  ✗ Request timeout`);
      }
      return null;
    }

    // We expect a 401 with WWW-Authenticate header
    if (response.status !== 401) {
      onLog?.(`  ✗ Expected 401, got ${response.status}`);
      return null;
    }

    const wwwAuth = response.headers.get('www-authenticate');
    const resourceMetadataUrl = parseResourceMetadataFromHeader(wwwAuth);

    if (!resourceMetadataUrl) {
      onLog?.(`  ✗ No resource_metadata in WWW-Authenticate header`);
      return null;
    }

    // SSRF protection: validate the resource_metadata URL
    const urlCheck = isUrlSafeToFetch(resourceMetadataUrl);
    if (!urlCheck.safe) {
      onLog?.(`  ✗ Unsafe resource_metadata URL rejected: ${urlCheck.reason}`);
      return null;
    }

    onLog?.(`  Found resource_metadata hint`);

    // Fetch protected resource metadata to get authorization server
    const authServerUrl = await fetchProtectedResourceMetadata(resourceMetadataUrl, onLog);
    if (!authServerUrl) {
      return null;
    }

    // Fetch authorization server metadata (normalize URL to avoid double slashes)
    const normalizedAuthServer = normalizeUrl(authServerUrl);
    const authServerMetadataUrl = `${normalizedAuthServer}/.well-known/oauth-authorization-server`;
    return await tryFetchAuthServerMetadata(authServerMetadataUrl, onLog);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    onLog?.(`  ✗ RFC 9728 discovery failed: ${msg}`);
    return null;
  }
}

/**
 * Discovers OAuth metadata using progressive discovery per RFC 8414 and RFC 9728.
 * Returns the first successful metadata, or null if all fail.
 *
 * Discovery order:
 * 1. RFC 9728: Parse resource_metadata from WWW-Authenticate header on 401
 * 2. Origin root: `{origin}/.well-known/oauth-authorization-server`
 * 3. Path-scoped: `{origin}/.well-known/oauth-authorization-server{pathname}`
 */
export async function discoverOAuthMetadata(
  mcpUrl: string,
  onLog?: (message: string) => void
): Promise<OAuthMetadata | null> {
  let url: URL;
  try {
    url = new URL(mcpUrl);
  } catch {
    onLog?.(`Invalid MCP URL: ${mcpUrl}`);
    return null;
  }

  onLog?.(`Discovering OAuth metadata for ${mcpUrl}`);

  // 1. Try RFC 9728 protected resource discovery first (handles Polo AI MCP and other compliant servers)
  const rfc9728Metadata = await discoverViaProtectedResource(mcpUrl, onLog);
  if (rfc9728Metadata) {
    return rfc9728Metadata;
  }

  // 2. Fall back to RFC 8414 discovery locations
  const candidates = [
    // Origin root (most common for MCP servers)
    `${url.origin}/.well-known/oauth-authorization-server`,
    // Path-scoped (RFC 8414 allows this)
    `${url.origin}/.well-known/oauth-authorization-server${url.pathname}`,
  ];

  for (const candidate of candidates) {
    const metadata = await tryFetchAuthServerMetadata(candidate, onLog);
    if (metadata) {
      return metadata;
    }
  }

  onLog?.(`No OAuth metadata found for ${mcpUrl}`);
  return null;
}
