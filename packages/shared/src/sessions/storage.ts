/**
 * Session Storage
 *
 * Workspace-scoped session CRUD operations.
 * Sessions are stored at {workspaceRootPath}/sessions/{id}/session.jsonl
 * Each session folder contains:
 * - session.jsonl (main data in JSONL format: line 1 = header, lines 2+ = messages)
 * - attachments/ (file attachments)
 * - plans/ (plan files for Safe Mode)
 * - data/ (transform_data tool output: JSON files for datatable/spreadsheet blocks)
 * - long_responses/ (full tool results that were summarized due to size limits)
 * - downloads/ (binary files downloaded from API sources: PDFs, images, archives, etc.)
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'fs';
import { join, basename } from 'path';
import { generateUniqueSessionId } from './slug-generator.ts';
import { toPortablePath, expandPath } from '../utils/paths.ts';
import { perf } from '../utils/perf.ts';
import type {
  SessionConfig,
  StoredSession,
  SessionMetadata,
  SessionTokenUsage,
  SessionHeader,
  SessionStatus,
} from './types.ts';
import type { Plan } from '../agent/plan-types.ts';
import { validateSessionStatus } from '../statuses/validation.ts';
import { debug } from '../utils/debug.ts';
import { getStatusCategory } from '../statuses/storage.ts';
import { readSessionHeader, readSessionJsonl } from './jsonl.ts';
import { sessionPersistenceQueue } from './persistence-queue.ts';
import {
  defaultWorkspaceSessionStorage,
  type SessionStorage,
} from './session-storage.ts';

// Re-export types for convenience
export type { SessionConfig } from './types.ts';

// ============================================================
// Directory Utilities
// ============================================================

/**
 * Ensure sessions directory exists for a workspace
 */
export function ensureSessionsDir(
  workspaceRootPath: string,
  storage: SessionStorage = defaultWorkspaceSessionStorage,
): string {
  return storage.ensureSessionsRoot(workspaceRootPath);
}

/**
 * Get path to a session's directory
 *
 * SECURITY: Uses sanitizeSessionId() as defense-in-depth to prevent path traversal.
 * Callers should still validate sessionId before calling this function.
 */
export function getSessionPath(
  workspaceRootPath: string,
  sessionId: string,
  storage: SessionStorage = defaultWorkspaceSessionStorage,
): string {
  return storage.getSessionPath(workspaceRootPath, sessionId);
}

/**
 * Get path to a session's JSONL file (inside session folder)
 */
export function getSessionFilePath(
  workspaceRootPath: string,
  sessionId: string,
  storage: SessionStorage = defaultWorkspaceSessionStorage,
): string {
  return storage.getSessionFilePath(workspaceRootPath, sessionId);
}

/**
 * Ensure session directory exists with all subdirectories
 */
export function ensureSessionDir(
  workspaceRootPath: string,
  sessionId: string,
  storage: SessionStorage = defaultWorkspaceSessionStorage,
): string {
  return storage.ensureSession(workspaceRootPath, sessionId);
}

/**
 * Get the attachments directory for a session
 */
export function getSessionAttachmentsPath(
  workspaceRootPath: string,
  sessionId: string,
  storage: SessionStorage = defaultWorkspaceSessionStorage,
): string {
  return storage.getAttachmentsPath(workspaceRootPath, sessionId);
}

/**
 * Get the plans directory for a session
 */
export function getSessionPlansPath(
  workspaceRootPath: string,
  sessionId: string,
  storage: SessionStorage = defaultWorkspaceSessionStorage,
): string {
  return storage.getPlansPath(workspaceRootPath, sessionId);
}

/**
 * Get the data directory for a session (transform_data tool output)
 */
export function getSessionDataPath(
  workspaceRootPath: string,
  sessionId: string,
  storage: SessionStorage = defaultWorkspaceSessionStorage,
): string {
  return storage.getDataPath(workspaceRootPath, sessionId);
}

/**
 * Get the downloads directory for a session (binary files from API responses)
 */
export function getSessionDownloadsPath(
  workspaceRootPath: string,
  sessionId: string,
  storage: SessionStorage = defaultWorkspaceSessionStorage,
): string {
  return storage.getDownloadsPath(workspaceRootPath, sessionId);
}

// ============================================================
// Session ID Generation
// ============================================================

/**
 * Get existing session IDs for collision detection
 */
function getExistingSessionIds(workspaceRootPath: string, storage: SessionStorage): Set<string> {
  const sessionsDir = storage.getSessionsRoot(workspaceRootPath);
  if (!existsSync(sessionsDir)) {
    return new Set();
  }
  const entries = readdirSync(sessionsDir, { withFileTypes: true });
  return new Set(entries.filter(e => e.isDirectory()).map(e => e.name));
}

/**
 * Generate a human-readable session ID
 * Format: YYMMDD-adjective-noun (e.g., 260111-swift-river)
 */
export function generateSessionId(
  workspaceRootPath: string,
  storage: SessionStorage = defaultWorkspaceSessionStorage,
): string {
  const existingIds = getExistingSessionIds(workspaceRootPath, storage);
  return generateUniqueSessionId(existingIds);
}

// ============================================================
// Session CRUD
// ============================================================

/**
 * Create a new session for a workspace
 */
export async function createSession(
  workspaceRootPath: string,
  options?: CreateSessionOptions,
): Promise<SessionConfig> {
  return createSessionWithStorage(workspaceRootPath, defaultWorkspaceSessionStorage, options);
}

export interface CreateSessionOptions {
    name?: string;
    workingDirectory?: string;
    permissionMode?: SessionConfig['permissionMode'];
    /** POO-565: initial plan-mode overlay for the new session. */
    planMode?: SessionConfig['planMode'];
    enabledSourceSlugs?: string[];
    model?: string;
    llmConnection?: string;
    hidden?: boolean;
    origin?: 'cli-run' | 'cli-exec';
    popoverOwner?: string;
    systemPromptPreset?: string;
    sessionStatus?: SessionConfig['sessionStatus'];
    labels?: string[];
    isFlagged?: boolean;
    /** Immutable ProductSpace binding assigned at creation time */
    productSpaceId?: string;
    /** Immutable trusted Admin account binding assigned at creation time (R32-2) */
    accountId?: string;
    /** POO-205 (Q2): immutable Project binding for enterprise sessions */
    projectId?: string;
    /** POO-196 R3 P12-5, POO-205 revised: project identity snapshot (name +
     *  optional introduction + optional editable instructions) persisted on
     *  project sessions and re-injected into every model request context. */
    projectContext?: { name: string; purpose?: string; instructions?: string };
}

export async function createSessionWithStorage(
  workspaceRootPath: string,
  storage: SessionStorage,
  options?: CreateSessionOptions,
): Promise<SessionConfig> {
  ensureSessionsDir(workspaceRootPath, storage);

  const now = Date.now();
  let sessionId = '';
  for (let attempt = 0; attempt < 20; attempt++) {
    sessionId = generateSessionId(workspaceRootPath, storage);
    try {
      // Reserve the public session ID atomically. The old scan-then-recursive-
      // mkdir sequence could let concurrent runtimes select and share one ID.
      storage.reserveSession(workspaceRootPath, sessionId);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt === 19) throw error;
      sessionId = '';
    }
  }
  if (!sessionId) throw new Error('Failed to reserve a unique session ID');

  // Set sdkCwd to initial working directory or session path - this never changes
  // The SDK stores session transcripts at ~/.claude/projects/{cwd-slugified}/
  // If workingDirectory changes later, sdkCwd stays the same to preserve session resumption
  const sdkCwd = options?.workingDirectory ?? getSessionPath(workspaceRootPath, sessionId, storage);

  const session: SessionConfig = {
    id: sessionId,
    workspaceRootPath,
    name: options?.name,
    createdAt: now,
    lastUsedAt: now,
    workingDirectory: options?.workingDirectory,
    sdkCwd,
    permissionMode: options?.permissionMode,
    planMode: options?.planMode,
    enabledSourceSlugs: options?.enabledSourceSlugs,
    model: options?.model,
    llmConnection: options?.llmConnection,
    hidden: options?.hidden,
    origin: options?.origin,
    systemPromptPreset: options?.systemPromptPreset,
    sessionStatus: options?.sessionStatus,
    labels: options?.labels,
    isFlagged: options?.isFlagged,
    productSpaceId: options?.productSpaceId,
    accountId: options?.accountId,
    projectId: options?.projectId,
    projectContext: options?.projectContext,
  };

  // Save empty session
  const storedSession: StoredSession = {
    ...session,
    messages: [],
    tokenUsage: {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      contextTokens: 0,
      costUsd: 0,
    },
  };
  try {
    await saveSessionWithStorage(storedSession, storage);
  } catch (error) {
    storage.delete(workspaceRootPath, sessionId);
    throw error;
  }

  return session;
}

/**
 * Get or create a session with a specific ID
 * Used for --session <id> flag to allow user-defined session IDs
 */
export async function getOrCreateSessionById(
  workspaceRootPath: string,
  sessionId: string
): Promise<SessionConfig> {
  const existing = loadSession(workspaceRootPath, sessionId);
  if (existing) {
    return {
      id: existing.id,
      sdkSessionId: existing.sdkSessionId,
      workspaceRootPath: existing.workspaceRootPath,
      name: existing.name,
      createdAt: existing.createdAt,
      lastUsedAt: existing.lastUsedAt,
      sdkCwd: existing.sdkCwd,
      workingDirectory: existing.workingDirectory,
    };
  }

  // Create new session with the specified ID
  ensureSessionsDir(workspaceRootPath);

  // Create session directory with all subdirectories (plans, attachments)
  ensureSessionDir(workspaceRootPath, sessionId);

  const now = Date.now();
  // Set sdkCwd to session path - this never changes (ensures SDK can find session transcripts)
  const sdkCwd = getSessionPath(workspaceRootPath, sessionId);

  const session: SessionConfig = {
    id: sessionId,
    workspaceRootPath,
    sdkCwd,
    createdAt: now,
    lastUsedAt: now,
  };

  const storedSession: StoredSession = {
    ...session,
    messages: [],
    tokenUsage: {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      contextTokens: 0,
      costUsd: 0,
    },
  };
  await saveSession(storedSession);

  return session;
}

/**
 * Save session immediately using the persistence queue.
 * Enqueues the session and flushes to ensure immediate write.
 *
 * This unified approach ensures all session writes go through the same
 * async code path, which is more reliable on Windows.
 *
 * Writes in JSONL format: line 1 = header, lines 2+ = messages
 */
export async function saveSession(session: StoredSession): Promise<void> {
  await saveSessionWithStorage(session, defaultWorkspaceSessionStorage);
}

export async function saveSessionWithStorage(
  session: StoredSession,
  storage: SessionStorage,
): Promise<void> {
  storage.persistenceQueue.enqueue(session);
  await storage.persistenceQueue.flush(session.id);
}

/**
 * Queue session for async persistence with debouncing.
 * Multiple rapid calls are coalesced into a single write.
 * Use this during active sessions to avoid blocking the main thread.
 */
export { sessionPersistenceQueue, getHeaderMetadataSignature } from './persistence-queue.js'

/**
 * Load session by ID
 * Loads session from folder structure in JSONL format.
 */
export function loadSession(workspaceRootPath: string, sessionId: string): StoredSession | null {
  return loadSessionWithStorage(workspaceRootPath, sessionId, defaultWorkspaceSessionStorage);
}

export function loadSessionWithStorage(
  workspaceRootPath: string,
  sessionId: string,
  storage: SessionStorage,
): StoredSession | null {
  const end = perf.start('session.loadSession', { sessionId });

  const jsonlPath = getSessionFilePath(workspaceRootPath, sessionId, storage);
  if (existsSync(jsonlPath)) {
    const session = readSessionJsonl(jsonlPath);
    if (session) {
      end();
      return session;
    }
  }

  end();
  return null;
}

/**
 * List sessions for a workspace
 * Lists sessions from folder structure.
 *
 * Uses JSONL header for fast loading (only reads first line of each file).
 */
export function listSessions(workspaceRootPath: string): SessionMetadata[] {
  return listSessionsWithStorage(workspaceRootPath, defaultWorkspaceSessionStorage);
}

export function listSessionsWithStorage(
  workspaceRootPath: string,
  storage: SessionStorage,
): SessionMetadata[] {
  const span = perf.span('session.listSessions');
  const sessionsDir = storage.getSessionsRoot(workspaceRootPath);
  if (!existsSync(sessionsDir)) {
    span.end();
    return [];
  }

  const entries = readdirSync(sessionsDir, { withFileTypes: true });
  span.mark('readdir');
  const sessions: SessionMetadata[] = [];

  for (const entry of entries) {
    if (entry.isDirectory()) {
      const sessionId = entry.name;
      const sessionDir = join(sessionsDir, sessionId);
      const jsonlFile = join(sessionDir, 'session.jsonl');

      // Clean up orphaned .tmp files from crashed atomic writes.
      // These are harmless but waste disk space.
      const tmpFile = jsonlFile + '.tmp';
      if (existsSync(tmpFile)) {
        try { unlinkSync(tmpFile); } catch { /* ignore */ }
      }

      if (existsSync(jsonlFile)) {
        const header = readSessionHeader(jsonlFile);
        if (header) {
          const metadata = headerToMetadata(header, workspaceRootPath, storage);
          if (metadata) sessions.push(metadata);
        }
      }
    }
  }
  span.mark('parsed');
  span.setMetadata('count', sessions.length);

  // Sort by lastUsedAt descending (most recent first)
  const sorted = sessions.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  span.end();
  return sorted;
}

/**
 * POO-240 U2 (U2 review M2): read ONE session's metadata from its record's
 * first line — the per-session unit of `listSessionsWithStorage` without the
 * whole-store readdir. The migration's step-8 rebuild calls this per migrated
 * session instead of listing the entire project store once per session
 * (a quadratic rescan). `storeRootPath` plays the workspace-root role the
 * list path uses for a project store.
 */
export function readSessionMetadataFromRecord(
  recordPath: string,
  storeRootPath: string,
  storage: SessionStorage,
): SessionMetadata | null {
  if (!existsSync(recordPath)) return null;
  const header = readSessionHeader(recordPath);
  if (!header) return null;
  return headerToMetadata(header, storeRootPath, storage);
}

/**
 * Convert SessionHeader to SessionMetadata
 * Used for fast session list loading from JSONL format.
 */
function headerToMetadata(
  header: SessionHeader,
  workspaceRootPath: string,
  storage: SessionStorage,
): SessionMetadata | null {
  try {
    // Migration: accept old 'todoState' field from pre-rename session files
    const rawStatus = header.sessionStatus ?? (header as unknown as { todoState?: string }).todoState;
    // Validate sessionStatus against workspace status config
    const validatedStatus = validateSessionStatus(workspaceRootPath, rawStatus);

    // Count plan files for this session
    const planCount = listPlanFiles(workspaceRootPath, header.id, storage).length;

    // Migration: For sessions created before sdkCwd was added, use workingDirectory as fallback.
    const workingDir = header.workingDirectory ? expandPath(header.workingDirectory) : undefined;
    const sdkCwd = header.sdkCwd ? expandPath(header.sdkCwd) : workingDir;

    // Destructure fields that don't exist on SessionMetadata or need overrides.
    // NOTE: pendingQuestion is intentionally KEPT — restart hydration needs the
    // full payload in metadata so getSessions can restore the waiting-for-answer
    // badge and the renderer card without loading messages.
    const {
      enabledSourceSlugs: _es, pendingPlanExecution: _pp, approvedPlan: _ap,
      sessionStatus: _ss, workingDirectory: _wd, sdkCwd: _sc,
      workspaceRootPath: _wrp, ...headerFields
    } = header;

    return {
      ...headerFields,
      workspaceRootPath,
      sessionStatus: validatedStatus,
      planCount: planCount > 0 ? planCount : undefined,
      workingDirectory: workingDir,
      sdkCwd,
    } as SessionMetadata;
  } catch (error) {
    debug(`[sessions] Failed to convert header to metadata for session "${header?.id}" in ${workspaceRootPath}:`, error);
    return null;
  }
}

/**
 * Delete a session and its associated files
 * Deletes session folder and all associated files
 */
export function deleteSession(workspaceRootPath: string, sessionId: string): boolean {
  return deleteSessionWithStorage(workspaceRootPath, sessionId, defaultWorkspaceSessionStorage);
}

export function deleteSessionWithStorage(
  workspaceRootPath: string,
  sessionId: string,
  storage: SessionStorage,
): boolean {
  try {
    storage.persistenceQueue.cancel(sessionId);
    // Delete session directory (includes session.json, attachments, plans)
    const sessionDir = getSessionPath(workspaceRootPath, sessionId, storage);
    if (existsSync(sessionDir)) {
      rmSync(sessionDir, { recursive: true });
    }

    return true;
  } catch {
    return false;
  }
}

/**
 * POO-417 review note (comment only — no behavior change): unlike
 * updateSessionMetadata above, the other header-writing paths in this file —
 * clearSessionMessages below, updateSessionSdkId, and the pending-plan
 * execution family further down — still persist through the record's OWN
 * embedded `workspaceRootPath` (the persistence queue materializes there), so
 * a record with a stale legacy header root re-materializes at the old root
 * when written through them. updateSessionMetadata's addressed-root re-pin is
 * the pattern to copy if any of these ever needs to honor a cross-root store
 * address.
 */
/**
 * Clear messages from a session while preserving metadata.
 * Used for /clear command to reset conversation without creating a new session.
 * Also clears the SDK session ID to start a fresh Claude conversation.
 */
export async function clearSessionMessages(workspaceRootPath: string, sessionId: string): Promise<void> {
  const session = loadSession(workspaceRootPath, sessionId);
  if (session) {
    // Clear messages and SDK session ID but preserve metadata
    session.messages = [];
    session.sdkSessionId = undefined;
    // Reset token usage to zero
    session.tokenUsage = {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      contextTokens: 0,
      costUsd: 0,
    };
    await saveSession(session);
  }
}

/**
 * Get or create the latest session for a workspace
 * Uses listActiveSessions to exclude archived sessions
 */
export async function getOrCreateLatestSession(workspaceRootPath: string): Promise<SessionConfig> {
  const sessions = listActiveSessions(workspaceRootPath);
  if (sessions.length > 0 && sessions[0]) {
    const latest = sessions[0];
    return {
      id: latest.id,
      sdkSessionId: latest.sdkSessionId,
      workspaceRootPath: latest.workspaceRootPath,
      name: latest.name,
      createdAt: latest.createdAt,
      lastUsedAt: latest.lastUsedAt,
    };
  }
  return createSession(workspaceRootPath);
}

// ============================================================
// Session Metadata Updates
// ============================================================

/**
 * Update SDK session ID for a session
 */
export async function updateSessionSdkId(
  workspaceRootPath: string,
  sessionId: string,
  sdkSessionId: string
): Promise<void> {
  const session = loadSession(workspaceRootPath, sessionId);
  if (session) {
    session.sdkSessionId = sdkSessionId;
    await saveSession(session);
  }
}

/**
 * Check if sdkCwd can be safely updated for a session.
 *
 * sdkCwd is normally immutable because the SDK stores session transcripts at
 * ~/.claude/projects/{cwd-slugified}/. However, it's safe to update sdkCwd if
 * no SDK interaction has occurred yet (no transcripts to preserve).
 *
 * @returns true if sdkCwd can be updated (no messages and no SDK session ID)
 */
export function canUpdateSdkCwd(session: StoredSession): boolean {
  // Safe to update if:
  // 1. No messages have been sent yet (no conversation to preserve)
  // 2. No SDK session ID (no transcript exists at the sdkCwd path)
  return session.messages.length === 0 && !session.sdkSessionId;
}

/**
 * Update session metadata
 */
export async function updateSessionMetadata(
  workspaceRootPath: string,
  sessionId: string,
  updates: Partial<Pick<SessionConfig,
    | 'isFlagged'
    | 'name'
    | 'sessionStatus'
    | 'labels'
    | 'lastReadMessageId'
    | 'hasUnread'
    // POO-467: notification center per-session state (header-only writes)
    | 'lastFresh'
    | 'needsAttention'
    | 'needsKind'
    | 'needsSummary'
    | 'enabledSourceSlugs'
    | 'workingDirectory'
    | 'sdkCwd'
    | 'permissionMode'
    | 'sharedUrl'
    | 'sharedId'
    | 'sharedWriteToken'
    | 'model'
    | 'llmConnection'
    | 'isArchived'
    | 'archivedAt'
    // POO-134: cold-start Goal recovery. Header-only writes so booting a
    // session with a running Goal never hydrates its full message history.
    | 'goal'
    | 'goalHistory'
    | 'goalProjectionRevision'
    // POO-481: cold-start plan recovery (active → paused(app_quit)) — the
    // same header-only discipline.
    | 'plan'
    | 'planProjectionRevision'
  >>,
  storage: SessionStorage = defaultWorkspaceSessionStorage,
): Promise<void> {
  const session = loadSessionWithStorage(workspaceRootPath, sessionId, storage);
  if (!session) return;

  if (updates.isFlagged !== undefined) session.isFlagged = updates.isFlagged;
  if (updates.name !== undefined) session.name = updates.name;
  if (updates.sessionStatus !== undefined) session.sessionStatus = updates.sessionStatus;
  if (updates.labels !== undefined) session.labels = updates.labels;
  if (updates.enabledSourceSlugs !== undefined) session.enabledSourceSlugs = updates.enabledSourceSlugs;
  if (updates.workingDirectory !== undefined) session.workingDirectory = updates.workingDirectory;
  if (updates.sdkCwd !== undefined) session.sdkCwd = updates.sdkCwd;
  if (updates.permissionMode !== undefined) session.permissionMode = updates.permissionMode;
  if ('lastReadMessageId' in updates) session.lastReadMessageId = updates.lastReadMessageId;
  if ('hasUnread' in updates) session.hasUnread = updates.hasUnread;
  // POO-467: 'in updates' (not !== undefined) so clearing (needsAttention:
  // false / lastFresh: undefined) is representable — same contract as the
  // sharedUrl family below.
  if ('lastFresh' in updates) session.lastFresh = updates.lastFresh;
  if ('needsAttention' in updates) session.needsAttention = updates.needsAttention;
  if ('needsKind' in updates) session.needsKind = updates.needsKind;
  if ('needsSummary' in updates) session.needsSummary = updates.needsSummary;
  if ('sharedUrl' in updates) session.sharedUrl = updates.sharedUrl;
  if ('sharedId' in updates) session.sharedId = updates.sharedId;
  if ('sharedWriteToken' in updates) session.sharedWriteToken = updates.sharedWriteToken;
  if (updates.model !== undefined) session.model = updates.model;
  if (updates.llmConnection !== undefined) session.llmConnection = updates.llmConnection;
  if (updates.isArchived !== undefined) session.isArchived = updates.isArchived;
  if ('archivedAt' in updates) session.archivedAt = updates.archivedAt;
  // POO-134: 'in updates' (not !== undefined) so a recovery that CLEARS the
  // current projection (terminal/ended) is representable.
  if ('goal' in updates) session.goal = updates.goal;
  if ('goalHistory' in updates) session.goalHistory = updates.goalHistory;
  if ('goalProjectionRevision' in updates) session.goalProjectionRevision = updates.goalProjectionRevision;
  // POO-481: same 'in updates' contract for the plan record + projection
  // revision (a null plan is representable).
  if ('plan' in updates) session.plan = updates.plan;
  if ('planProjectionRevision' in updates) session.planProjectionRevision = updates.planProjectionRevision;

  // POO-417 (U2 review M1 residue): the save must land in the SAME store the
  // record was loaded from. The persistence queue materializes at the record's
  // OWN `workspaceRootPath`; a record whose header still carries a stale root
  // (e.g. a personal-history migration copy — the migrated header deliberately
  // keeps the legacy root, see the header-minimality contract) would be
  // re-materialized at the OLD root instead of the store this call addressed.
  session.workspaceRootPath = workspaceRootPath;
  await saveSessionWithStorage(session, storage);
}

/**
 * Flag a session
 */
export async function flagSession(workspaceRootPath: string, sessionId: string): Promise<void> {
  await updateSessionMetadata(workspaceRootPath, sessionId, { isFlagged: true });
}

/**
 * Unflag a session
 */
export async function unflagSession(workspaceRootPath: string, sessionId: string): Promise<void> {
  await updateSessionMetadata(workspaceRootPath, sessionId, { isFlagged: false });
}

/**
 * Set session status
 */
export async function setSessionStatus(
  workspaceRootPath: string,
  sessionId: string,
  sessionStatus: SessionStatus
): Promise<void> {
  await updateSessionMetadata(workspaceRootPath, sessionId, { sessionStatus });
}

/**
 * Set labels for a session
 */
export async function setSessionLabels(
  workspaceRootPath: string,
  sessionId: string,
  labels: string[]
): Promise<void> {
  await updateSessionMetadata(workspaceRootPath, sessionId, { labels });
}

/**
 * Archive a session
 */
export async function archiveSession(workspaceRootPath: string, sessionId: string): Promise<void> {
  await updateSessionMetadata(workspaceRootPath, sessionId, {
    isArchived: true,
    archivedAt: Date.now(),
  });
}

/**
 * Unarchive a session
 */
export async function unarchiveSession(workspaceRootPath: string, sessionId: string): Promise<void> {
  await updateSessionMetadata(workspaceRootPath, sessionId, {
    isArchived: false,
    archivedAt: undefined,
  });
}

// ============================================================
// Pending Plan Execution (Accept & Compact flow)
// ============================================================

/**
 * Set pending plan execution state.
 * Called when user clicks "Accept & Compact" - stores the plan path
 * so it can be executed after compaction, even if the page reloads.
 */
export async function setPendingPlanExecution(
  workspaceRootPath: string,
  sessionId: string,
  planPath: string,
  draftInputSnapshot?: string,
  storage: SessionStorage = defaultWorkspaceSessionStorage,
): Promise<void> {
  const session = loadSessionWithStorage(workspaceRootPath, sessionId, storage);
  if (!session) return;

  session.pendingPlanExecution = {
    planPath,
    draftInputSnapshot,
    awaitingCompaction: true,
    executionDispatched: false,
  };
  await saveSessionWithStorage(session, storage);
}

/**
 * Mark compaction as complete for pending plan execution.
 * Called when compaction_complete event fires - sets awaitingCompaction to false
 * so reload recovery knows compaction finished and can trigger execution.
 */
export async function markCompactionComplete(
  workspaceRootPath: string,
  sessionId: string,
  storage: SessionStorage = defaultWorkspaceSessionStorage,
): Promise<void> {
  const session = loadSessionWithStorage(workspaceRootPath, sessionId, storage);
  if (!session?.pendingPlanExecution) return;

  session.pendingPlanExecution.awaitingCompaction = false;
  await saveSessionWithStorage(session, storage);
}

/**
 * Mark pending plan execution as already dispatched from the UI.
 * This prevents reload recovery from sending the same approval message twice
 * if cleanup fails after the send has already been kicked off.
 */
export async function markPendingPlanExecutionDispatched(
  workspaceRootPath: string,
  sessionId: string,
  storage: SessionStorage = defaultWorkspaceSessionStorage,
): Promise<void> {
  const session = loadSessionWithStorage(workspaceRootPath, sessionId, storage);
  if (!session?.pendingPlanExecution) return;

  session.pendingPlanExecution.executionDispatched = true;
  await saveSessionWithStorage(session, storage);
}

/**
 * Clear pending plan execution state.
 * Called after plan execution is sent, on new user message, or when
 * the pending execution is no longer relevant.
 */
export async function clearPendingPlanExecution(
  workspaceRootPath: string,
  sessionId: string,
  storage: SessionStorage = defaultWorkspaceSessionStorage,
): Promise<void> {
  const session = loadSessionWithStorage(workspaceRootPath, sessionId, storage);
  if (!session) return;

  delete session.pendingPlanExecution;
  await saveSessionWithStorage(session, storage);
}

/**
 * Get pending plan execution state for a session.
 * Used on reload to check if we need to resume plan execution.
 */
export function getPendingPlanExecution(
  workspaceRootPath: string,
  sessionId: string,
  storage: SessionStorage = defaultWorkspaceSessionStorage,
): { planPath: string; draftInputSnapshot?: string; awaitingCompaction: boolean; executionDispatched: boolean } | null {
  const session = loadSessionWithStorage(workspaceRootPath, sessionId, storage);
  if (!session?.pendingPlanExecution) return null;
  return {
    ...session.pendingPlanExecution,
    executionDispatched: session.pendingPlanExecution.executionDispatched === true,
  };
}

// ============================================================
// Approved Plan marker (POO-569 B2, D6)
// ============================================================

/**
 * POO-569 B2: record the approved-plan marker. Written when the user accepts
 * a plan — INDEPENDENT of pendingPlanExecution (that one is cleared when the
 * execution message is dispatched and therefore cannot cover a
 * mid-execution auto compaction). While set, the worker reinjects the plan
 * file after every compaction. A later accept overwrites; only an explicit
 * clearApprovedPlan removes it.
 */
export async function setApprovedPlan(
  workspaceRootPath: string,
  sessionId: string,
  planPath: string,
  storage: SessionStorage = defaultWorkspaceSessionStorage,
): Promise<void> {
  const session = loadSessionWithStorage(workspaceRootPath, sessionId, storage);
  if (!session) return;

  session.approvedPlan = {
    planPath,
    approvedAt: Date.now(),
  };
  await saveSessionWithStorage(session, storage);
}

/**
 * POO-569 B2: clear the approved-plan marker. The plan-injection lifecycle's
 * manual-off exit (the 565 手动关 / 不做了 outcomes wire in at integration).
 */
export async function clearApprovedPlan(
  workspaceRootPath: string,
  sessionId: string,
  storage: SessionStorage = defaultWorkspaceSessionStorage,
): Promise<void> {
  const session = loadSessionWithStorage(workspaceRootPath, sessionId, storage);
  if (!session) return;

  delete session.approvedPlan;
  await saveSessionWithStorage(session, storage);
}

/**
 * POO-569 B2: read the approved-plan marker for a session (null = none).
 *
 * Review P1-3: reads ONLY the header line (readSessionHeader) — the marker
 * lives on the SessionHeader (SESSION_FIELDS), so the previous full
 * readSessionJsonl per call parsed every message of the session on EVERY
 * prompt assembly (SessionManager.getApprovedPlan rides the chat() path).
 */
export function getApprovedPlan(
  workspaceRootPath: string,
  sessionId: string,
  storage: SessionStorage = defaultWorkspaceSessionStorage,
): { planPath: string; approvedAt: number } | null {
  const jsonlPath = getSessionFilePath(workspaceRootPath, sessionId, storage);
  if (!existsSync(jsonlPath)) return null;
  const header = readSessionHeader(jsonlPath);
  if (!header?.approvedPlan) return null;
  return { ...header.approvedPlan };
}

// ============================================================
// Session Filtering
// ============================================================

/**
 * List flagged sessions (excludes archived)
 */
export function listFlaggedSessions(workspaceRootPath: string): SessionMetadata[] {
  return listActiveSessions(workspaceRootPath).filter(s => s.isFlagged === true);
}

/**
 * List completed sessions (category: closed)
 * Includes done, cancelled, and any custom "closed" statuses
 * Excludes archived sessions
 */
export function listCompletedSessions(workspaceRootPath: string): SessionMetadata[] {
  return listActiveSessions(workspaceRootPath).filter(s => {
    const category = getStatusCategory(workspaceRootPath, s.sessionStatus || 'todo');
    return category === 'closed';
  });
}

/**
 * List inbox sessions (category: open)
 * Includes todo, in-progress, needs-review, and any custom "open" statuses
 * Excludes archived sessions
 */
export function listInboxSessions(workspaceRootPath: string): SessionMetadata[] {
  return listActiveSessions(workspaceRootPath).filter(s => {
    const category = getStatusCategory(workspaceRootPath, s.sessionStatus || 'todo');
    return category === 'open';
  });
}

/**
 * List archived sessions
 */
export function listArchivedSessions(workspaceRootPath: string): SessionMetadata[] {
  return listSessions(workspaceRootPath).filter(s => s.isArchived === true);
}

/**
 * List active (non-archived) sessions
 */
export function listActiveSessions(workspaceRootPath: string): SessionMetadata[] {
  return listSessions(workspaceRootPath).filter(s => s.isArchived !== true);
}

/**
 * Delete archived sessions older than the specified number of days
 * Returns the number of sessions deleted
 */
export function deleteOldArchivedSessions(workspaceRootPath: string, retentionDays: number): number {
  const cutoffTime = Date.now() - (retentionDays * 24 * 60 * 60 * 1000);
  const archivedSessions = listArchivedSessions(workspaceRootPath);
  let deletedCount = 0;

  for (const session of archivedSessions) {
    // Use archivedAt if available, otherwise fall back to lastUsedAt
    const archiveTime = session.archivedAt ?? session.lastUsedAt;
    if (archiveTime < cutoffTime) {
      if (deleteSession(workspaceRootPath, session.id)) {
        deletedCount++;
      }
    }
  }

  return deletedCount;
}

// ============================================================
// Plan Storage (Session-Scoped)
// ============================================================

/**
 * Slugify a string for file names
 */
function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[/\\:*?"<>|]/g, '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .trim();
}

/**
 * Generate a unique, readable file name for a plan
 */
function generatePlanFileName(plan: Plan, plansDir: string): string {
  let name = plan.title || plan.context?.substring(0, 50) || 'untitled';
  let slug = slugify(name);

  if (slug.length > 40) {
    slug = slug.substring(0, 40).replace(/-$/, '');
  }

  const date = new Date().toISOString().split('T')[0];
  const baseName = `${date}-${slug}`;

  let fileName = baseName;
  let counter = 2;

  while (existsSync(join(plansDir, `${fileName}.md`))) {
    fileName = `${baseName}-${counter}`;
    counter++;
  }

  return fileName;
}

/**
 * Ensure the plans directory exists
 */
function ensurePlansDir(workspaceRootPath: string, sessionId: string): string {
  const plansDir = getSessionPlansPath(workspaceRootPath, sessionId);
  if (!existsSync(plansDir)) {
    mkdirSync(plansDir, { recursive: true });
  }
  return plansDir;
}

/**
 * Format a plan as markdown
 */
export function formatPlanAsMarkdown(plan: Plan): string {
  const lines: string[] = [];

  lines.push(`# ${plan.title}`);
  lines.push('');
  lines.push(`**Status:** ${plan.state}`);
  lines.push(`**Created:** ${new Date(plan.createdAt).toISOString()}`);
  if (plan.updatedAt !== plan.createdAt) {
    lines.push(`**Updated:** ${new Date(plan.updatedAt).toISOString()}`);
  }
  lines.push('');

  if (plan.context) {
    lines.push('## Summary');
    lines.push('');
    lines.push(plan.context);
    lines.push('');
  }

  lines.push('## Steps');
  lines.push('');
  for (const step of plan.steps) {
    const checkbox = step.status === 'completed' ? '[x]' : '[ ]';
    const status = step.status === 'in_progress' ? ' *(in progress)*' : '';
    lines.push(`- ${checkbox} ${step.description}${status}`);
    if (step.details) {
      lines.push(`  - Tools: ${step.details}`);
    }
  }
  lines.push('');

  if (plan.refinementHistory && plan.refinementHistory.length > 0) {
    lines.push('## Refinement History');
    lines.push('');
    for (const entry of plan.refinementHistory) {
      lines.push(`### Round ${entry.round}`);
      lines.push(`**Feedback:** ${entry.feedback}`);
      if (entry.questions && entry.questions.length > 0) {
        lines.push(`**Questions:** ${entry.questions.join(', ')}`);
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}

/**
 * Parse a markdown plan file back to a Plan object
 */
export function parsePlanFromMarkdown(content: string, planId: string): Plan | null {
  try {
    const lines = content.split('\n');

    const titleLine = lines.find(l => l.startsWith('# '));
    const title = titleLine ? titleLine.substring(2).trim() : 'Untitled Plan';

    const statusLine = lines.find(l => l.startsWith('**Status:**'));
    const stateStr = statusLine ? statusLine.replace('**Status:**', '').trim() : 'ready';
    const state = (['creating', 'refining', 'ready', 'executing', 'completed', 'cancelled'].includes(stateStr)
      ? stateStr
      : 'ready') as Plan['state'];

    const summaryIdx = lines.findIndex(l => l === '## Summary');
    const stepsIdx = lines.findIndex(l => l === '## Steps');
    let context = '';
    if (summaryIdx !== -1 && stepsIdx !== -1) {
      context = lines.slice(summaryIdx + 2, stepsIdx).join('\n').trim();
    }

    const steps: Plan['steps'] = [];
    if (stepsIdx !== -1) {
      for (let i = stepsIdx + 2; i < lines.length; i++) {
        const line = lines[i];
        if (!line || line.startsWith('##')) break;
        if (line.startsWith('- [')) {
          const isCompleted = line.startsWith('- [x]');
          const isInProgress = line.includes('*(in progress)*');
          const description = line
            .replace(/^- \[[ x]\] /, '')
            .replace(' *(in progress)*', '')
            .trim();
          steps.push({
            id: `step-${steps.length + 1}`,
            description,
            status: isCompleted ? 'completed' : isInProgress ? 'in_progress' : 'pending',
          });
        }
      }
    }

    return {
      id: planId,
      title,
      state,
      context,
      steps,
      refinementRound: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
  } catch {
    return null;
  }
}

/**
 * Save a plan to a markdown file
 */
export function savePlanToFile(
  workspaceRootPath: string,
  sessionId: string,
  plan: Plan,
  fileName?: string
): string {
  const plansDir = ensurePlansDir(workspaceRootPath, sessionId);
  const name = fileName || generatePlanFileName(plan, plansDir);
  const filePath = join(plansDir, `${name}.md`);
  const content = formatPlanAsMarkdown(plan);

  writeFileSync(filePath, content, 'utf-8');
  return filePath;
}

/**
 * Load a plan from a markdown file by name
 */
export function loadPlanFromFile(
  workspaceRootPath: string,
  sessionId: string,
  fileName: string
): Plan | null {
  const plansDir = getSessionPlansPath(workspaceRootPath, sessionId);
  const filePath = join(plansDir, `${fileName}.md`);
  if (!existsSync(filePath)) {
    return null;
  }

  try {
    const content = readFileSync(filePath, 'utf-8');
    return parsePlanFromMarkdown(content, fileName);
  } catch {
    return null;
  }
}

/**
 * Load a plan from a full file path
 */
export function loadPlanFromPath(filePath: string): Plan | null {
  if (!existsSync(filePath)) {
    return null;
  }

  try {
    const content = readFileSync(filePath, 'utf-8');
    const fileName = basename(filePath).replace('.md', '') || 'unknown';
    return parsePlanFromMarkdown(content, fileName);
  } catch {
    return null;
  }
}

/**
 * List all plan files in a session
 */
export function listPlanFiles(
  workspaceRootPath: string,
  sessionId: string,
  storage: SessionStorage = defaultWorkspaceSessionStorage,
): Array<{ name: string; path: string; modifiedAt: number }> {
  const plansDir = getSessionPlansPath(workspaceRootPath, sessionId, storage);
  if (!existsSync(plansDir)) {
    return [];
  }

  try {
    const files = readdirSync(plansDir)
      .filter(f => f.endsWith('.md'))
      .map(f => {
        const filePath = join(plansDir, f);
        const stats = existsSync(filePath) ? statSync(filePath) : null;
        return {
          name: f.replace('.md', ''),
          path: filePath,
          modifiedAt: stats?.mtimeMs || 0,
        };
      })
      .sort((a, b) => b.modifiedAt - a.modifiedAt);

    return files;
  } catch {
    return [];
  }
}

/**
 * Delete a plan file
 */
export function deletePlanFile(
  workspaceRootPath: string,
  sessionId: string,
  fileName: string
): boolean {
  const plansDir = getSessionPlansPath(workspaceRootPath, sessionId);
  const filePath = join(plansDir, `${fileName}.md`);
  if (existsSync(filePath)) {
    unlinkSync(filePath);
    return true;
  }
  return false;
}

/**
 * Get the most recent plan file for a session
 */
export function getMostRecentPlanFile(
  workspaceRootPath: string,
  sessionId: string
): { name: string; path: string } | null {
  const files = listPlanFiles(workspaceRootPath, sessionId);
  return files.length > 0 ? files[0]! : null;
}

// ============================================================
// Attachments Directory
// ============================================================

/**
 * Ensure attachments directory exists
 */
export function ensureAttachmentsDir(workspaceRootPath: string, sessionId: string): string {
  const dir = getSessionAttachmentsPath(workspaceRootPath, sessionId);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}
