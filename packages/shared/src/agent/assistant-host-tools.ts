/**
 * Main-assistant host tools — shared types, executor port, adapter entry and
 * publish confirmation gate (POO-286 U1).
 *
 * The three desktop tools (`polo_image_generate`, `polo_image_batch`,
 * `polo_publish_airdrop`) are DEFINED in `@polo-ai/session-tools-core` as
 * backend tools but EXECUTED by the desktop host. The execution path is a
 * single entry point, `executeAssistantHostTool`, which reads the session's
 * `executeHostTool` callback (registered by SessionManager); a missing
 * callback or an uninstalled executor fails closed with an explicit
 * "not available" tool text — the tools never execute host code directly from
 * a backend subprocess.
 *
 * Visibility is fail-closed too: `assistantHostToolsAvailable()` is a
 * process-level static set by the desktop host (same shape as
 * `setPublishTicketIssuer`). CLI / remote / headless surfaces never set it, so
 * the default `allowHostTools: false` filter keeps the tool set unchanged
 * everywhere else (plan D1).
 */

import { ASSISTANT_HOST_TOOL_NAMES } from '@polo-ai/session-tools-core';
import { getSessionScopedToolCallbacks } from './session-scoped-tool-callback-registry.ts';
import type { SessionWorkdir } from './session-workdir.ts';
import type { SessionWorkdirErrorCode } from './session-workdir.ts';
import type { ManagedBillingHooks } from '../credentials/managed-billing-observation.ts';

// POO-286: the canonical tool-name list lives with the tool definitions in
// session-tools-core; re-exported here so the agent barrel exposes one home
// for the host-tool surface.
export { ASSISTANT_HOST_TOOL_NAMES };

/** True when `name` is one of the three main-assistant host tools. */
export function isAssistantHostToolName(name: string): boolean {
  return (ASSISTANT_HOST_TOOL_NAMES as readonly string[]).includes(name);
}

// ============================================================
// Adapter-facing result shapes
// ============================================================

/** Text-only tool result shape both adapters (Pi / Claude) understand. */
export type HostToolText = { content: string; isError: boolean };

export type SessionFileSaveResult =
  | { ok: true; path: string; absolutePath: string; bytes: number }
  | { ok: false; code: SessionWorkdirErrorCode; message: string };

/** Registered per session in `SessionScopedToolCallbacks.executeHostTool`. */
export type ExecuteHostToolFn = (toolName: string, args: Record<string, unknown>) => Promise<HostToolText>;

/** Registered per session in `SessionScopedToolCallbacks.saveSessionFile`. */
export type SaveSessionFileFn = (
  rawPath: string,
  bytes: Uint8Array,
  options?: { maxBytes?: number },
) => Promise<SessionFileSaveResult>;

// ============================================================
// Executor port (implemented by the Electron main process, U5)
// ============================================================

export type AssistantSettlement = 'pending' | 'confirmed' | 'no_charge' | 'unknown';

export interface AssistantImageFile {
  /** Workdir-relative path (the key the model sees). */
  path: string;
  absolutePath: string;
  mimeType: string;
  bytes: number;
  width?: number;
  height?: number;
}

export type AssistantImageItemResult =
  | { ok: true; requestId: string; settlement: AssistantSettlement; files: AssistantImageFile[] }
  /** POO-286 P3: `message` carries the human-readable reason when known (model-facing rows). */
  | { ok: false; code: string; message?: string };

/**
 * POO-286 review R3: appended to `metering_unconfirmed` failures. The code has
 * THREE distinct causes and the hint must not blur them:
 * - `admin_unreachable` — the admin server did not answer (TIMEOUT /
 *   NETWORK_ERROR / SERVER_ERROR / status >= 500): honest text is "retry
 *   later with the SAME model"; claiming a missing model route would send the
 *   model chasing a different model for nothing.
 * - `refused` — a deterministic admin rejection (e.g. VALIDATION_ERROR,
 *   FORBIDDEN, 4xx): names the model so a chat model id reads as the space
 *   refusing it for image metering.
 * - `unclassified` — non-AdminError / cause unknown (the admission error is
 *   not available at this layer): strictly neutral.
 */
export type MeteringUnconfirmedHintKind = 'admin_unreachable' | 'refused' | 'unclassified';

export function meteringUnconfirmedHint(
  kind: MeteringUnconfirmedHintKind,
  options?: { model?: string; errorCode?: string },
): string {
  const errorCode = options?.errorCode ? ` [${options.errorCode}]` : '';
  if (kind === 'admin_unreachable') {
    return ` (metering could not be confirmed because the admin server did not answer${errorCode}; nothing was generated or charged — retry later with the same model)`;
  }
  if (kind === 'refused' && options?.model) {
    return ` (model "${options.model}" was refused by this space's image metering${errorCode}; use an image model such as the ones listed for polo_image_generate)`;
  }
  return ' (metering could not be confirmed before any request was sent; nothing was generated or charged)';
}

/**
 * True when a failure message already carries one of the category texts above
 * — callers must not append a second hint on top of a dispatcher-provided one.
 */
export function messageCarriesMeteringHint(message: string | undefined): boolean {
  if (!message) return false;
  return message.includes('metering could not be confirmed')
    || message.includes("was refused by this space's image metering");
}

export interface AssistantHostToolImageInput {
  connectionSlug: string;
  billing: ManagedBillingHooks;
  signal: AbortSignal;
  workdir: SessionWorkdir;
  items: Array<{
    prompt: string;
    model?: string;
    size?: string;
    n?: number;
    referenceImagePaths?: string[];
    outputDir: string;
  }>;
}

export interface AssistantHostToolDeployInput {
  name: string;
  projectId?: string;
  verifyUrl?: boolean;
}

export interface AssistantHostToolDeployFile {
  path: string;
  read: () => Promise<Uint8Array>;
}

export type AssistantHostToolDeployResult =
  | {
      ok: true;
      provider: 'airdrop';
      projectId: string;
      slug: string;
      url: string;
      version: number;
      isPublic: boolean;
      verified?: boolean;
      verifyStatus?: number;
    }
  | { ok: false; code: string; detail?: string };

// ============================================================
// Deploy-time read failure (POO-379 review round 2, P2-2)
// ============================================================

/**
 * Why the deploy-time read of one approved publish file failed. Thrown by the
 * orchestration's lazy `read()` closures, mapped by the desktop executor's
 * `deployFiles` catch into a static, content-free `detail` on the
 * `publish_failed` result — before this error the model only ever saw the
 * bare code and could not tell a changed project from a host failure.
 */
export type PublishFileReadErrorReason =
  | 'changed_after_prepare'
  | 'unreadable';

/**
 * The canonical model-facing detail per reason. Static and CONTENT-FREE by
 * contract: no path (relative or absolute) and no file content ever enters —
 * it is interpolated into `AirDrop deploy failed: publish_failed (<detail>)`.
 * Wording fits both the first publish (after a confirmation) and the update
 * path (no confirmation).
 */
export function publishFileReadFailureDetail(reason: PublishFileReadErrorReason): string {
  return reason === 'changed_after_prepare'
    ? 'the project files changed while the publish was being prepared; nothing was published - call polo_publish_airdrop again'
    : 'an approved project file could no longer be read; nothing was published - call polo_publish_airdrop again';
}

/**
 * Thrown by a publish deploy file's lazy `read()` when the file can no longer
 * be delivered as proven at collection time: the sha256 digest no longer
 * matches (`changed_after_prepare`) or the read itself failed — file replaced
 * or removed, unreadable (`unreadable`). Lives here so BOTH the orchestration
 * (server-core) and the desktop executor (electron main) import the same
 * class from the shared host-tool surface, with no new dependency edge.
 */
export class PublishFileReadError extends Error {
  readonly reason: PublishFileReadErrorReason;

  constructor(reason: PublishFileReadErrorReason) {
    // The message IS the canonical detail: content-free by contract.
    super(publishFileReadFailureDetail(reason));
    this.name = 'PublishFileReadError';
    this.reason = reason;
  }
}

/**
 * The desktop-host executor port. Installed once per process (U5); the
 * session-scoped orchestration (U4) resolves accounts, billing and the
 * working directory before calling into it.
 */
export interface AssistantHostToolExecutor {
  /** One billing run per call; per-item fault isolation. */
  image(input: AssistantHostToolImageInput): Promise<AssistantImageItemResult[]>;
  airdrop: {
    status(accountId: string): Promise<{ bound: boolean; account?: { id: string; name: string } }>;
    bind(accountId: string): Promise<{ ok: true; account: { id: string; name: string } } | { ok: false; code: string; detail?: string }>;
    deployFiles(
      accountId: string,
      input: AssistantHostToolDeployInput,
      files: ReadonlyArray<AssistantHostToolDeployFile>,
    ): Promise<AssistantHostToolDeployResult>;
  };
}

// ============================================================
// Process-level visibility port (plan D1 / D16)
// ============================================================

let assistantHostToolsInstalled = false;

/**
 * Called by the desktop host once the executor is installed. Process-level
 * static — deliberately NOT part of the per-turn `syncSessionToolRegistration`
 * drift detection (plan U2): the executor exists for the whole process
 * lifetime or not at all.
 */
export function setAssistantHostToolsAvailable(next: boolean): void {
  assistantHostToolsInstalled = next;
}

/** True only on a desktop host that installed the executor. Defaults to false. */
export function assistantHostToolsAvailable(): boolean {
  return assistantHostToolsInstalled;
}

// ============================================================
// Adapter entry (plan D2) — the single execution path
// ============================================================

/**
 * Execute a main-assistant host tool for a session. Reads the session's
 * `executeHostTool` callback at CALL time (never cached), so a session that
 * lost its executor stops resolving immediately. Every failure mode — unknown
 * tool name, missing session callbacks, uninstalled executor, executor error —
 * returns an `isError` tool text instead of throwing, so adapters can feed it
 * back to the model verbatim.
 */
export async function executeAssistantHostTool(
  sessionId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<HostToolText> {
  if (!isAssistantHostToolName(toolName)) {
    return { content: `Tool "${toolName}" is not available in this session.`, isError: true };
  }
  const execute = getSessionScopedToolCallbacks(sessionId)?.executeHostTool;
  if (!execute) {
    return {
      content: `${toolName} is not available in this session: the desktop host executor is not installed.`,
      isError: true,
    };
  }
  try {
    return await execute(toolName, args ?? {});
  } catch (error) {
    return {
      content: `${toolName} failed: ${error instanceof Error ? error.message : String(error)}`,
      isError: true,
    };
  }
}

// ============================================================
// Publish confirmation gate (plan D11)
// ============================================================

export interface HostActionConfirmationRequest {
  requestId: string;
  description: string;
  /** Multi-line detail shown in the confirmation card (account, dir, files…). */
  detail: string;
}

export type PresentHostConfirmationFn = (request: HostActionConfirmationRequest) => void;

interface PendingHostConfirmation {
  resolve: (allowed: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
  signal: AbortSignal | undefined;
  onAbort: () => void;
}

const DEFAULT_HOST_CONFIRMATION_TIMEOUT_MS = 120_000;

/**
 * Confirmation gate for the FIRST publish of a new AirDrop project.
 *
 * Behavior mirrors `BrowserActionAuthorization` (plan D11):
 * - `request` asserts the session scope is still current BEFORE showing
 *   anything, and returns false when the turn's abort signal already fired.
 * - 120 seconds without a decision count as a denial.
 * - The turn's abort signal counts as a denial.
 * - `present` throwing means the confirmation UI could not be shown — the
 *   request is denied and the error propagates so the caller can map it.
 * - `resolve(id, true)` re-runs `assertCurrent` (stop / account switch /
 *   agent change during the wait count as denial; nothing is published).
 * - `cancel` denies every pending request (session destroyed).
 */
export class HostActionConfirmationGate {
  private readonly pending = new Map<string, PendingHostConfirmation>();

  constructor(
    private readonly deps: {
      assertCurrent: () => void;
      /** Per-turn abort signal getter; undefined means "no abort source". */
      signal?: () => AbortSignal | undefined;
      /** Override for tests; defaults to 120 seconds. */
      timeoutMs?: number;
    },
  ) {}

  request(request: HostActionConfirmationRequest, present: PresentHostConfirmationFn): Promise<boolean> {
    this.deps.assertCurrent();
    const signal = this.deps.signal?.();
    if (signal?.aborted) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>(resolvePromise => {
      const onAbort = () => this.settle(request.requestId, false);
      const timer = setTimeout(() => this.settle(request.requestId, false), this.deps.timeoutMs ?? DEFAULT_HOST_CONFIRMATION_TIMEOUT_MS);
      // Register BEFORE present() so a synchronous resolve (or a synchronous
      // throw) inside present is handled against live state.
      this.pending.set(request.requestId, { resolve: resolvePromise, timer, signal, onAbort });
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        present(request);
      } catch (error) {
        // The confirmation card could not be shown: drop the entry WITHOUT
        // resolving, then propagate. The caller must be able to distinguish
        // "presentation unavailable" from a user denial (plan D11 maps it to
        // publish_confirmation_unavailable), so request() rejects here.
        this.drop(request.requestId);
        throw error;
      }
    });
  }

  /**
   * Deliver the user's decision. Returns true when a pending request was
   * consumed (first resolution wins; unknown/stale ids return false).
   * Approvals re-check the session scope — a stale scope is a denial.
   */
  resolve(requestId: string, allowed: boolean): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) {
      return false;
    }
    if (allowed) {
      try {
        this.deps.assertCurrent();
      } catch {
        this.settle(requestId, false);
        return true;
      }
    }
    this.settle(requestId, allowed);
    return true;
  }

  /** Deny every pending request (session destroyed / turn torn down). */
  cancel(): void {
    for (const requestId of [...this.pending.keys()]) {
      this.settle(requestId, false);
    }
  }

  private settle(requestId: string, allowed: boolean): void {
    const entry = this.pending.get(requestId);
    if (!entry) {
      return;
    }
    this.drop(requestId);
    entry.resolve(allowed);
  }

  /** Remove a pending entry's timer/listener WITHOUT resolving its promise. */
  private drop(requestId: string): void {
    const entry = this.pending.get(requestId);
    if (!entry) {
      return;
    }
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    entry.signal?.removeEventListener('abort', entry.onAbort);
  }
}
