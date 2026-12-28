/**
 * Sessions Module
 *
 * Public exports for workspace-scoped session management.
 *
 * Sessions are stored in JSONL format:
 * - Line 1: SessionHeader (metadata for fast list loading)
 * - Lines 2+: StoredMessage (one message per line)
 */

// Types
export type {
  SessionStatus,
  SessionTokenUsage,
  StoredMessage,
  SessionConfig,
  StoredSession,
  SessionMetadata,
  SessionHeader,
  SessionPersistentField,
  ThinkingLevelOrigin,
  PendingAgentResume,
  SessionHistoryMigration,
  SessionAttentionKind,
  SessionLastFresh,
} from './types.ts';

// Field constants
export { SESSION_PERSISTENT_FIELDS } from './types.ts';
// NOTE(POO-565 U2): the permission-state codec is NOT re-exported here on
// purpose — the sessions index pulls node-only modules (validation.ts etc.)
// into any browser bundle that imports it. The codec is exposed through the
// dedicated '@polo-ai/shared/sessions/permission-state-codec' exports entry
// in package.json instead (browser-safe pure functions).

export type { SessionStorage, SessionStorageOwner } from './session-storage.ts';
export {
  WorkspaceSessionStorage,
  RootedSessionStorage,
  defaultWorkspaceSessionStorage,
  projectSessionStoreRoot,
  listProjectSessionStoreRoots,
  probeSessionStoreRoot,
  invalidateSessionStoreProbeCache,
  ensureSessionDirectoryPrivate,
} from './session-storage.ts';

// POO-205: one-shot legacy → project store migration (beta hard cut).
export {
  planProjectStoreMigration,
  commitProjectStoreMigration,
  type ProjectStoreMigrationMove,
  type ProjectStoreMigrationPlan,
  type ProjectStoreMigrationOptions,
} from './project-store-migration.ts';

// Storage functions
export {
  // Directory utilities
  ensureSessionsDir,
  ensureSessionDir,
  getSessionPath,
  getSessionFilePath,
  getSessionAttachmentsPath,
  getSessionPlansPath,
  getSessionDataPath,
  getSessionDownloadsPath,
  ensureAttachmentsDir,
  // ID generation
  generateSessionId,
  // Session CRUD
  createSession,
  getOrCreateSessionById,
  saveSession,
  loadSession,
  listSessions,
  readSessionMetadataFromRecord,
  deleteSession,
  clearSessionMessages,
  getOrCreateLatestSession,
  // Metadata updates
  updateSessionSdkId,
  updateSessionMetadata,
  canUpdateSdkCwd,
  flagSession,
  unflagSession,
  setSessionStatus,
  // Pending plan execution (Accept & Compact flow)
  setPendingPlanExecution,
  markCompactionComplete,
  markPendingPlanExecutionDispatched,
  clearPendingPlanExecution,
  getPendingPlanExecution,
  // POO-569 B2: approved-plan marker (compaction reinjection, D6)
  setApprovedPlan,
  clearApprovedPlan,
  getApprovedPlan,
  // Session filtering
  listFlaggedSessions,
  listCompletedSessions,
  listInboxSessions,
  // Archive management
  archiveSession,
  unarchiveSession,
  listArchivedSessions,
  listActiveSessions,
  deleteOldArchivedSessions,
  // Plan storage
  formatPlanAsMarkdown,
  parsePlanFromMarkdown,
  savePlanToFile,
  loadPlanFromFile,
  loadPlanFromPath,
  listPlanFiles,
  deletePlanFile,
  getMostRecentPlanFile,
  // Async persistence queue
  sessionPersistenceQueue,
  // Header metadata signature (for self-triggered event suppression)
  getHeaderMetadataSignature,
} from './storage.ts';

// JSONL helpers (for direct access if needed)
export {
  SESSION_PATH_TOKEN,
  readSessionHeader,
  readSessionJsonl,
  writeSessionJsonl,
  createSessionHeader,
} from './jsonl.ts';

// Field utilities
export { pickSessionFields } from './utils.ts';

// Slug generator utilities
export {
  generateDatePrefix,
  generateHumanSlug,
  generateUniqueSessionId,
  parseSessionId,
  isHumanReadableId,
} from './slug-generator.ts';

// Word lists (for customization if needed)
export { ADJECTIVES, NOUNS } from './word-lists.ts';

// Session ID validation (security)
export {
  validateSessionId,
  sanitizeSessionId,
} from './validation.ts';

// Session bundle (export/import/dispatch)
export type {
  SessionBundle,
  BundleFile,
  BundleBranchInfo,
  DispatchMode,
} from './bundle.ts';
export {
  serializeSession,
  validateBundle,
  MAX_BUNDLE_SIZE_BYTES,
} from './bundle.ts';
