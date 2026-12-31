import { existsSync, writeFileSync } from 'fs';
import { join } from 'path';
import { ensureConfigDir, getAdminPersonalMemory } from './storage.ts';
import { CONFIG_DIR } from './paths.ts';
import { readJsonFileSync } from '../utils/files.ts';
import { i18n } from '../i18n/index.ts';
import { LOCALE_REGISTRY, type LanguageCode } from '../i18n/registry.ts';
import {
  MAX_HOME_RECENT_APP_ID_LENGTH,
  MAX_HOME_RECENT_CONTEXT_KEY_LENGTH,
  type HomeRecentAppPreference,
  type HomeRecentAppsByContext,
} from './home-recent.ts';
import {
  MAX_HOME_QUICK_ACCESS_APPS,
  MAX_HOME_QUICK_ACCESS_CONTEXT_KEY_LENGTH,
  sanitizeHomeQuickAccess,
  type HomeQuickAccessApp,
  type HomeQuickAccessByContext,
} from './home-quick-access.ts';
import {
  type OrganizationContextStorage,
  type OrganizationContextStorageByAccount,
  type OrganizationContextStoragePatch,
  type UnavailableOrganizationTombstonePreference,
  type VerifiedOrganizationContextPreference,
} from './organization-context.ts';
import type { DefaultProjectEntryByContext } from './default-project-entry.ts';
import { createProductSpaceContextKey, type AccountId, type ProductSpaceId } from '../product-spaces/index.ts';
import {
  sanitizeFirstRunSuggestions,
  sanitizeFrontDeskExcludedProjects,
  sanitizeSetupEntry,
  sanitizeUserNoteEntries,
  shallowMergeByContext,
  shallowMergeSetupEntry,
  shouldShowFirstRunSetupFromEntry,
  type FirstRunSuggestion,
  type FirstRunSuggestionsByContext,
  type FrontDeskExcludedProjectsByContext,
  type InsightDismissedByContext,
  type SetupEntryByContext,
  type SetupEntryPreference,
  type UserNoteEntry,
  type UserNotesByContext,
} from './first-run.ts';
export type {
  FirstRunSuggestion,
  FirstRunSuggestionsByContext,
  FrontDeskExcludedProjectsByContext,
  InsightDismissedByContext,
  SetupEntryByContext,
  SetupEntryPreference,
  UserNoteEntry,
  UserNoteSource,
  UserNotesByContext,
} from './first-run.ts';
import {
  AdminEntityIdSchema,
  ListOrganizationsResponseSchema,
} from '../admin/schemas.ts';
import {
  ListProductSpacesResponseSchema,
} from '../product-spaces/schemas.ts';
import type { ProductSpaceSummary } from '../product-spaces/types.ts';
import {
  type ProductSpaceContextStorage,
  type ProductSpaceContextStorageByAccount,
  type ProductSpaceContextStoragePatch,
  type ProductSpaceLegacyCleanupLedgerPreference,
  type VerifiedProductSpaceContextPreference,
} from './product-space-context.ts';
export type {
  HomeRecentAppKind,
  HomeRecentAppPreference,
  HomeRecentAppsByContext,
} from './home-recent.ts';
export type {
  HomeQuickAccessApp,
  HomeQuickAccessByContext,
} from './home-quick-access.ts';
export type {
  OrganizationContextStorage,
  OrganizationContextStorageByAccount,
  OrganizationContextStoragePatch,
  UnavailableOrganizationTombstonePreference,
  VerifiedOrganizationContextPreference,
} from './organization-context.ts';
export type {
  ProductSpaceContextStorage,
  ProductSpaceContextStorageByAccount,
  ProductSpaceContextStoragePatch,
  VerifiedProductSpaceContextPreference,
} from './product-space-context.ts';

export interface UserLocation {
  city?: string;
  region?: string;
  country?: string;
}

/**
 * Diff viewer display preferences
 * Persisted to preferences.json as a user-level setting
 */
export interface DiffViewerPreferences {
  /** Diff layout: 'unified' (stacked) or 'split' (side-by-side) */
  diffStyle?: 'unified' | 'split';
  /** Whether to disable background highlighting on changed lines */
  disableBackground?: boolean;
}

export interface UserPreferences {
  name?: string;
  timezone?: string;
  location?: UserLocation;
  language?: string;
  // Free-form notes the agent learns about the user
  notes?: string;
  // Diff viewer display preferences
  diffViewer?: DiffViewerPreferences;
  // Home launcher history, isolated by a versioned account/organization key.
  homeRecentApps?: HomeRecentAppsByContext;
  // Home quick-access shortcuts (POO-43), isolated by a versioned
  // account/product-space key. Only home shortcuts — never install state.
  homeQuickAccess?: HomeQuickAccessByContext;
  // Device-local, last verified Admin organization state, isolated by account.
  organizationContextStorage?: OrganizationContextStorageByAccount;
  // Device-local, last verified ProductSpace contract state, isolated by account.
  productSpaceContextStorage?: ProductSpaceContextStorageByAccount;
  // POO-240 P4: the per-scope default-project entry marker ("this device
  // already settled first entry for account × space"), isolated by the
  // versioned account/product-space context key. Read/written ONLY by the
  // main process (config/default-project-entry.ts) — no renderer channel.
  defaultProjectEntry?: DefaultProjectEntryByContext;
  // POO-516 V2: first-run SETUP + 首次认识 state, isolated by the versioned
  // account/product-space context key (键=createProductSpaceContextKey).
  // All five keys are OPTIONAL and shallow-merge in updatePreferences — a
  // write carrying one key never disturbs the others, and pre-POO-516
  // preferences files (no keys at all) keep reading unchanged.
  notesByContext?: UserNotesByContext;
  insightDismissed?: InsightDismissedByContext;
  setupEntry?: SetupEntryByContext;
  firstRunSuggestions?: FirstRunSuggestionsByContext;
  frontDeskExcludedProjects?: FrontDeskExcludedProjectsByContext;
  // Whether to include Co-Authored-By trailer on git commits (default: true)
  includeCoAuthoredBy?: boolean;
  // When the preferences were last updated
  updatedAt?: number;
}

const PREFERENCES_FILE = join(CONFIG_DIR, 'preferences.json');
const MAX_HOME_RECENT_APPS = 6;

function sanitizeHomeRecentApps(
  apps: readonly HomeRecentAppPreference[],
): HomeRecentAppPreference[] {
  return apps
    .filter(app => (
      app
      && typeof app.id === 'string'
      && app.id.length > 0
      && app.id.length <= MAX_HOME_RECENT_APP_ID_LENGTH
      && ['builtin', 'external', 'organization'].includes(app.kind)
      && Number.isFinite(app.openedAt)
      && app.openedAt >= 0
    ))
    .sort((left, right) => right.openedAt - left.openedAt)
    .slice(0, MAX_HOME_RECENT_APPS)
    .map(app => ({ ...app }));
}

export function loadPreferences(): UserPreferences {
  try {
    if (!existsSync(PREFERENCES_FILE)) {
      return {};
    }
    return readJsonFileSync<UserPreferences>(PREFERENCES_FILE);
  } catch {
    return {};
  }
}

export function savePreferences(prefs: UserPreferences): void {
  ensureConfigDir();
  prefs.updatedAt = Date.now();
  writeFileSync(PREFERENCES_FILE, JSON.stringify(prefs, null, 2), 'utf-8');
}

export function updatePreferences(updates: Partial<UserPreferences>): UserPreferences {
  const current = loadPreferences();
  const updated = {
    ...current,
    ...updates,
    // Merge location if provided
    location: updates.location
      ? { ...current.location, ...updates.location }
      : current.location,
    // Merge diffViewer if provided
    diffViewer: updates.diffViewer
      ? { ...current.diffViewer, ...updates.diffViewer }
      : current.diffViewer,
    // POO-516 V2: the first-run keys shallow-merge (per context key REPLACE,
    // every untouched context key survives). Absent on the write = keep the
    // stored value; `notes` above keeps its replace-whole-segment semantics
    // (不变项).
    notesByContext: updates.notesByContext
      ? shallowMergeByContext(current.notesByContext, updates.notesByContext)
      : current.notesByContext,
    insightDismissed: updates.insightDismissed
      ? shallowMergeByContext(current.insightDismissed, updates.insightDismissed)
      : current.insightDismissed,
    setupEntry: updates.setupEntry
      ? shallowMergeByContext(current.setupEntry, updates.setupEntry)
      : current.setupEntry,
    firstRunSuggestions: updates.firstRunSuggestions
      ? shallowMergeByContext(current.firstRunSuggestions, updates.firstRunSuggestions)
      : current.firstRunSuggestions,
    frontDeskExcludedProjects: updates.frontDeskExcludedProjects
      ? shallowMergeByContext(current.frontDeskExcludedProjects, updates.frontDeskExcludedProjects)
      : current.frontDeskExcludedProjects,
  };
  savePreferences(updated);
  return updated;
}

export function getHomeRecentApps(
  contextKey: string,
): HomeRecentAppPreference[] {
  if (!contextKey) return [];
  return sanitizeHomeRecentApps(
    loadPreferences().homeRecentApps?.[contextKey] ?? [],
  );
}

export function setHomeRecentApps(
  contextKey: string,
  apps: readonly HomeRecentAppPreference[],
): HomeRecentAppPreference[] {
  if (!contextKey || contextKey.length > MAX_HOME_RECENT_CONTEXT_KEY_LENGTH) {
    throw new Error('Home recent Apps context is invalid');
  }
  const current = loadPreferences();
  const sanitized = sanitizeHomeRecentApps(apps);
  savePreferences({
    ...current,
    homeRecentApps: {
      ...(current.homeRecentApps ?? {}),
      [contextKey]: sanitized,
    },
  });
  return sanitized;
}

export function getHomeQuickAccess(
  contextKey: string,
): HomeQuickAccessApp[] {
  if (!contextKey) return [];
  return sanitizeHomeQuickAccess(
    loadPreferences().homeQuickAccess?.[contextKey] ?? [],
  );
}

export function setHomeQuickAccess(
  contextKey: string,
  apps: readonly HomeQuickAccessApp[],
): HomeQuickAccessApp[] {
  if (!contextKey || contextKey.length > MAX_HOME_QUICK_ACCESS_CONTEXT_KEY_LENGTH) {
    throw new Error('Home quick-access context is invalid');
  }
  const current = loadPreferences();
  const sanitized = sanitizeHomeQuickAccess(apps).slice(
    0,
    MAX_HOME_QUICK_ACCESS_APPS,
  );
  savePreferences({
    ...current,
    homeQuickAccess: {
      ...(current.homeQuickAccess ?? {}),
      [contextKey]: sanitized,
    },
  });
  return sanitized;
}

// ---------------------------------------------------------------------------
// POO-516 V2 — first-run SETUP + 首次认识 preference IO. Keys are the
// versioned account/product-space context key; every write sanitizes and
// only ever touches its own key (the rest of the file round-trips).
// ---------------------------------------------------------------------------

function assertFirstRunContextKey(contextKey: string): void {
  if (!contextKey || contextKey.length === 0 || contextKey.length > 4096) {
    throw new Error('First-run context is invalid');
  }
}

export function getUserNoteEntries(contextKey: string): UserNoteEntry[] {
  if (!contextKey) return [];
  return sanitizeUserNoteEntries(loadPreferences().notesByContext?.[contextKey] ?? []);
}

/** Insert-or-update ONE note (upsert by id). Returns the sanitized list. */
export function upsertUserNoteEntry(contextKey: string, entry: UserNoteEntry): UserNoteEntry[] {
  assertFirstRunContextKey(contextKey);
  const sanitized = sanitizeUserNoteEntryInput(entry);
  const current = getUserNoteEntries(contextKey);
  const others = current.filter(row => row.id !== sanitized.id);
  const next = [...others, sanitized].sort((left, right) => right.updatedAt - left.updatedAt);
  savePreferences({
    ...loadPreferences(),
    notesByContext: shallowMergeByContext(loadPreferences().notesByContext, {
      [contextKey]: next,
    }),
  });
  return next;
}

/**
 * R2 (repro c) — remove ONE note by id WITHOUT the 删掉不补 ledger. This is
 * the ENGINE's replacement primitive: a stale insight entry superseded by a
 * new run is not a USER deletion — recording it would make the engine treat
 * its own past output as「user-deleted, never re-add」forever. Only the RPC
 * `deleteUserNoteEntry` (a human pressing delete) writes the ledger.
 */
export function removeUserNoteEntryNoLedger(contextKey: string, id: string): UserNoteEntry[] {
  assertFirstRunContextKey(contextKey);
  const next = getUserNoteEntries(contextKey).filter(row => row.id !== id);
  savePreferences({
    ...loadPreferences(),
    notesByContext: shallowMergeByContext(loadPreferences().notesByContext, {
      [contextKey]: next,
    }),
  });
  return next;
}

/** Delete ONE note by id (SETUP-08 删掉不补). Returns the remaining list. */
export function deleteUserNoteEntry(contextKey: string, id: string): UserNoteEntry[] {
  assertFirstRunContextKey(contextKey);
  const current = getUserNoteEntries(contextKey);
  const deleted = current.find(row => row.id === id);
  const next = current.filter(row => row.id !== id);
  const updates: Partial<UserPreferences> = {
    notesByContext: shallowMergeByContext(loadPreferences().notesByContext, {
      [contextKey]: next,
    }),
  };
  // POO-516 V14 (删除 ledger): insight-sourced deletions are recorded so
  // the engine never re-adds them on a future run.
  if (deleted?.source === 'insight') {
    const ledger = loadPreferences().insightDismissed?.[contextKey] ?? [];
    updates.insightDismissed = shallowMergeByContext(loadPreferences().insightDismissed, {
      [contextKey]: [...new Set([...ledger, id])],
    });
  }
  savePreferences({ ...loadPreferences(), ...updates });
  return next;
}

function sanitizeUserNoteEntryInput(entry: UserNoteEntry): UserNoteEntry {
  const sanitized = sanitizeUserNoteEntries([entry]);
  if (sanitized.length === 0) {
    throw new Error('User note entry is invalid');
  }
  return sanitized[0]!;
}

export function dismissInsight(contextKey: string, deletedIds?: string[]): void {
  assertFirstRunContextKey(contextKey);
  const current = loadPreferences().insightDismissed?.[contextKey] ?? [];
  const merged = [...new Set([...current, ...(deletedIds ?? [])])];
  savePreferences({
    ...loadPreferences(),
    insightDismissed: shallowMergeByContext(loadPreferences().insightDismissed, {
      [contextKey]: merged,
    }),
  });
}

/** POO-516 V14 (删除 ledger): the deleted insight-sourced note ids. */
export function getDismissedInsightIds(contextKey: string): string[] {
  if (!contextKey) return [];
  const value = loadPreferences().insightDismissed?.[contextKey];
  return Array.isArray(value) ? value : [];
}

export function getSetupEntry(contextKey: string): SetupEntryPreference {
  if (!contextKey) return {};
  return sanitizeSetupEntry(loadPreferences().setupEntry?.[contextKey]);
}

/**
 * Shallow-merge the SETUP entry markers for one space (SETUP-12 惰性回填:
 * a `connectedOnceAt` backfill keeps an existing `dismissedAt`).
 */
export function updateSetupEntry(contextKey: string, patch: SetupEntryPreference): SetupEntryPreference {
  assertFirstRunContextKey(contextKey);
  const next = shallowMergeSetupEntry(getSetupEntry(contextKey), sanitizeSetupEntry(patch));
  savePreferences({
    ...loadPreferences(),
    setupEntry: shallowMergeByContext(loadPreferences().setupEntry, {
      [contextKey]: next,
    }),
  });
  return next;
}

/** SETUP-01/05/06/12 — whether the SETUP 小窗 should open for this space. */
export function shouldShowFirstRunSetup(contextKey: string): boolean {
  if (!contextKey) return false;
  return shouldShowFirstRunSetupFromEntry(getSetupEntry(contextKey));
}

/** SETUP-05: the skip/×/outside-click exit — never auto-open again. */
export function dismissFirstRunSetup(contextKey: string): SetupEntryPreference {
  return updateSetupEntry(contextKey, { dismissedAt: Date.now() });
}

export function getFirstRunSuggestions(contextKey: string): FirstRunSuggestion[] {
  if (!contextKey) return [];
  return sanitizeFirstRunSuggestions(loadPreferences().firstRunSuggestions?.[contextKey] ?? []);
}

export function setFirstRunSuggestions(
  contextKey: string,
  suggestions: readonly FirstRunSuggestion[],
): FirstRunSuggestion[] {
  assertFirstRunContextKey(contextKey);
  const sanitized = sanitizeFirstRunSuggestions([...suggestions]);
  savePreferences({
    ...loadPreferences(),
    firstRunSuggestions: shallowMergeByContext(loadPreferences().firstRunSuggestions, {
      [contextKey]: sanitized,
    }),
  });
  return sanitized;
}

/** One suggestion dismissed → it never comes back (it is removed, not flagged). */
export function dismissFirstRunSuggestion(contextKey: string, id: string): FirstRunSuggestion[] {
  assertFirstRunContextKey(contextKey);
  const next = getFirstRunSuggestions(contextKey).filter(row => row.id !== id);
  savePreferences({
    ...loadPreferences(),
    firstRunSuggestions: shallowMergeByContext(loadPreferences().firstRunSuggestions, {
      [contextKey]: next,
    }),
  });
  return next;
}

export function getFrontDeskExcludedProjects(contextKey: string): string[] {
  if (!contextKey) return [];
  return sanitizeFrontDeskExcludedProjects(loadPreferences().frontDeskExcludedProjects?.[contextKey] ?? []);
}

export function setFrontDeskExcludedProjects(contextKey: string, projectIds: readonly string[]): string[] {
  assertFirstRunContextKey(contextKey);
  const sanitized = sanitizeFrontDeskExcludedProjects([...projectIds]);
  savePreferences({
    ...loadPreferences(),
    frontDeskExcludedProjects: shallowMergeByContext(loadPreferences().frontDeskExcludedProjects, {
      [contextKey]: sanitized,
    }),
  });
  return sanitized;
}

function sanitizeVerifiedOrganizationContext(
  value: unknown,
): VerifiedOrganizationContextPreference | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const candidate = value as Partial<VerifiedOrganizationContextPreference>;
  const organizations = ListOrganizationsResponseSchema.safeParse({
    organizations: candidate.organizationSummaries,
  });
  if (
    !organizations.success
    || (candidate.activeOrganizationId !== null
      && typeof candidate.activeOrganizationId !== 'string')
    || !Number.isSafeInteger(candidate.verifiedAt)
    || (candidate.verifiedAt ?? -1) < 0
  ) {
    return undefined;
  }
  if (
    candidate.activeOrganizationId
    && !organizations.data.organizations.some(
      organization => organization.id === candidate.activeOrganizationId,
    )
  ) {
    return undefined;
  }
  return {
    organizationSummaries: organizations.data.organizations,
    activeOrganizationId: candidate.activeOrganizationId ?? null,
    verifiedAt: candidate.verifiedAt!,
  };
}

function sanitizeUnavailableOrganizationTombstone(
  value: unknown,
): UnavailableOrganizationTombstonePreference | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const candidate = value as Partial<UnavailableOrganizationTombstonePreference>;
  const organizations = ListOrganizationsResponseSchema.safeParse({
    organizations: candidate.organization ? [candidate.organization] : [],
  });
  if (
    !organizations.success
    || !organizations.data.organizations[0]
    || !Number.isSafeInteger(candidate.recordedAt)
    || (candidate.recordedAt ?? -1) < 0
  ) {
    return undefined;
  }
  return {
    organization: organizations.data.organizations[0],
    recordedAt: candidate.recordedAt!,
  };
}

function sanitizeOrganizationContextStorage(
  value: unknown,
): OrganizationContextStorage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const candidate = value as OrganizationContextStorage;
  const verifiedContext = sanitizeVerifiedOrganizationContext(
    candidate.verifiedContext,
  );
  const unavailableTombstone = sanitizeUnavailableOrganizationTombstone(
    candidate.unavailableTombstone,
  );
  return verifiedContext || unavailableTombstone
    ? {
        ...(verifiedContext ? { verifiedContext } : {}),
        ...(unavailableTombstone ? { unavailableTombstone } : {}),
      }
    : null;
}

function assertOrganizationContextAccountId(accountId: string): void {
  if (!AdminEntityIdSchema.safeParse(accountId).success) {
    throw new Error('Organization context account is invalid');
  }
}

function getStoredOrganizationContext(
  preferences: UserPreferences,
  accountId: string,
): unknown {
  const byAccount = preferences.organizationContextStorage;
  return byAccount && Object.prototype.hasOwnProperty.call(byAccount, accountId)
    ? byAccount[accountId]
    : undefined;
}

export function getOrganizationContextStorage(
  accountId: string,
): OrganizationContextStorage | null {
  assertOrganizationContextAccountId(accountId);
  return sanitizeOrganizationContextStorage(
    getStoredOrganizationContext(loadPreferences(), accountId),
  );
}

export function updateOrganizationContextStorage(
  accountId: string,
  patch: OrganizationContextStoragePatch,
): OrganizationContextStorage | null {
  assertOrganizationContextAccountId(accountId);
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('Organization context patch is invalid');
  }

  const currentPreferences = loadPreferences();
  const current = sanitizeOrganizationContextStorage(
    getStoredOrganizationContext(currentPreferences, accountId),
  ) ?? {};
  const next: OrganizationContextStorage = { ...current };

  if (Object.prototype.hasOwnProperty.call(patch, 'verifiedContext')) {
    if (patch.verifiedContext === null) {
      delete next.verifiedContext;
    } else {
      const verified = sanitizeVerifiedOrganizationContext(
        patch.verifiedContext,
      );
      if (!verified) throw new Error('Verified organization context is invalid');
      next.verifiedContext = verified;
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'unavailableTombstone')) {
    if (patch.unavailableTombstone === null) {
      delete next.unavailableTombstone;
    } else {
      const tombstone = sanitizeUnavailableOrganizationTombstone(
        patch.unavailableTombstone,
      );
      if (!tombstone) {
        throw new Error('Unavailable organization tombstone is invalid');
      }
      next.unavailableTombstone = tombstone;
    }
  }

  const byAccount = {
    ...(currentPreferences.organizationContextStorage ?? {}),
  };
  if (next.verifiedContext || next.unavailableTombstone) {
    Object.defineProperty(byAccount, accountId, {
      configurable: true,
      enumerable: true,
      value: next,
      writable: true,
    });
  } else {
    delete byAccount[accountId];
  }
  savePreferences({
    ...currentPreferences,
    organizationContextStorage: byAccount,
  });
  return next.verifiedContext || next.unavailableTombstone ? next : null;
}

/**
 * One-shot direct-switch cleanup: drops the entire device-local legacy
 * Organization authorization context for every account. Workspace metadata
 * and user exports are structurally out of reach for this function.
 */
export function clearAllOrganizationContextStorage(): boolean {
  try {
    const currentPreferences = loadPreferences();
    if (!currentPreferences.organizationContextStorage) return true;
    savePreferences({
      ...currentPreferences,
      organizationContextStorage: {},
    });
    return true;
  } catch {
    return false;
  }
}

function sanitizeVerifiedProductSpaceContext(
  value: unknown,
): VerifiedProductSpaceContextPreference | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const candidate = value as Partial<VerifiedProductSpaceContextPreference>;
  const list = ListProductSpacesResponseSchema.safeParse(candidate.list);
  if (
    !list.success
    || (candidate.activeProductSpaceId !== null
      && typeof candidate.activeProductSpaceId !== 'string')
    || !Number.isSafeInteger(candidate.verifiedAt)
    || (candidate.verifiedAt ?? -1) < 0
  ) {
    return undefined;
  }
  const activeProductSpaceId = candidate.activeProductSpaceId ?? null;
  const activeIsListed = activeProductSpaceId
    && list.data.productSpaces.some(
      (space: ProductSpaceSummary) => space.id === activeProductSpaceId,
    );
  if (activeProductSpaceId && !activeIsListed) return undefined;
  return {
    list: list.data,
    activeProductSpaceId: activeProductSpaceId ?? null,
    verifiedAt: candidate.verifiedAt!,
  };
}

function sanitizeLegacyCleanupLedger(
  value: unknown,
): ProductSpaceLegacyCleanupLedgerPreference | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const candidate = value as Partial<ProductSpaceLegacyCleanupLedgerPreference>;
  if (
    !Number.isSafeInteger(candidate.completedAt)
    || (candidate.completedAt ?? -1) < 0
    || !candidate.results
    || typeof candidate.results !== 'object'
    || Array.isArray(candidate.results)
  ) {
    return undefined;
  }
  const results = Object.entries(candidate.results).filter(
    (entry): entry is [string, boolean] =>
      typeof entry[0] === 'string' && typeof entry[1] === 'boolean',
  );
  if (results.length === 0) return undefined;
  return {
    completedAt: candidate.completedAt!,
    results: Object.fromEntries(results),
  };
}

function sanitizeProductSpaceContextStorage(
  value: unknown,
): ProductSpaceContextStorage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const candidate = value as ProductSpaceContextStorage;
  const verifiedContext = sanitizeVerifiedProductSpaceContext(
    candidate.verifiedContext,
  );
  const legacyCleanup = sanitizeLegacyCleanupLedger(candidate.legacyCleanup);
  return verifiedContext || legacyCleanup
    ? {
        ...(verifiedContext ? { verifiedContext } : {}),
        ...(legacyCleanup ? { legacyCleanup } : {}),
      }
    : null;
}

function assertProductSpaceContextAccountId(accountId: string): void {
  if (!AdminEntityIdSchema.safeParse(accountId).success) {
    throw new Error('ProductSpace context account is invalid');
  }
}

function getStoredProductSpaceContext(
  preferences: UserPreferences,
  accountId: string,
): unknown {
  const byAccount = preferences.productSpaceContextStorage;
  return byAccount && Object.prototype.hasOwnProperty.call(byAccount, accountId)
    ? byAccount[accountId]
    : undefined;
}

export function getProductSpaceContextStorage(
  accountId: string,
): ProductSpaceContextStorage | null {
  assertProductSpaceContextAccountId(accountId);
  return sanitizeProductSpaceContextStorage(
    getStoredProductSpaceContext(loadPreferences(), accountId),
  );
}

export function updateProductSpaceContextStorage(
  accountId: string,
  patch: ProductSpaceContextStoragePatch,
): ProductSpaceContextStorage | null {
  assertProductSpaceContextAccountId(accountId);
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('ProductSpace context patch is invalid');
  }

  const currentPreferences = loadPreferences();
  const current = sanitizeProductSpaceContextStorage(
    getStoredProductSpaceContext(currentPreferences, accountId),
  ) ?? {};
  const next: ProductSpaceContextStorage = { ...current };

  if (Object.prototype.hasOwnProperty.call(patch, 'verifiedContext')) {
    if (patch.verifiedContext === null) {
      delete next.verifiedContext;
    } else {
      const verified = sanitizeVerifiedProductSpaceContext(
        patch.verifiedContext,
      );
      if (!verified) throw new Error('Verified ProductSpace context is invalid');
      next.verifiedContext = verified;
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'legacyCleanup')) {
    if (patch.legacyCleanup === null) {
      delete next.legacyCleanup;
    } else {
      const ledger = sanitizeLegacyCleanupLedger(patch.legacyCleanup);
      if (!ledger) throw new Error('ProductSpace cleanup ledger is invalid');
      next.legacyCleanup = ledger;
    }
  }

  const byAccount = {
    ...(currentPreferences.productSpaceContextStorage ?? {}),
  };
  if (next.verifiedContext || next.legacyCleanup) {
    Object.defineProperty(byAccount, accountId, {
      configurable: true,
      enumerable: true,
      value: next,
      writable: true,
    });
  } else {
    delete byAccount[accountId];
  }
  savePreferences({
    ...currentPreferences,
    productSpaceContextStorage: byAccount,
  });
  return next.verifiedContext || next.legacyCleanup ? next : null;
}

export function getPreferencesPath(): string {
  return PREFERENCES_FILE;
}

/**
 * POO-487: the identity-name seam behind the system prompt's Name line. The
 * name NO LONGER comes from prefs.name (retired) — server-core installs a
 * reader that resolves the CURRENT conversation space's name (enterprise
 * space = that space's membership displayName; personal/no space = the
 * account displayName; all empty → null, and NO Name line is emitted at
 * all). Tests install a stub; the default reads nothing.
 */
export type PromptIdentityNameReader = (
  accountId: string | null | undefined,
  productSpaceId: string | null | undefined,
) => string | null | undefined;

let promptIdentityNameReader: PromptIdentityNameReader | null = null;

export function setPromptIdentityNameReader(reader: PromptIdentityNameReader | null): void {
  promptIdentityNameReader = reader;
}

/**
 * Resolve the CURRENT conversation space's display name for the system
 * prompt via the installed reader (server-core installs it; tests stub it).
 * No reader / read failure / empty answer → null (no Name line).
 */
export function resolvePromptIdentityName(
  session?: { accountId?: string; productSpaceId?: string } | null,
): string | null {
  if (!promptIdentityNameReader) return null;
  try {
    return (promptIdentityNameReader(session?.accountId, session?.productSpaceId) ?? '').trim() || null;
  } catch {
    return null;
  }
}

/**
 * POO-516 V15: the versioned space-notes key for a session's scope, or
 * undefined when the caller cannot name the current space (personal/no
 * space/legacy context). The injection chain passes this so the prompt sees
 * only the CURRENT space's entries — 拿不到 = 不传 = the output stays
 * byte-identical to the pre-POO-516 shape.
 */
export function resolveNotesScopeKey(
  session?: { accountId?: string; productSpaceId?: string } | null,
): string | undefined {
  if (!session?.accountId || !session?.productSpaceId) return undefined;
  return createProductSpaceContextKey(session.accountId as AccountId, session.productSpaceId as ProductSpaceId);
}

/** The injected 对这个空间的了解 section — entries capped, newest first. */
const MAX_NOTES_INJECTION_ENTRIES = 50;
const MAX_NOTES_INJECTION_CHARS = 4000;

function buildSpaceNotesSection(entries: UserNoteEntry[]): string | null {
  if (entries.length === 0) return null;
  const ordered = [...entries].sort((left, right) => right.updatedAt - left.updatedAt);
  const texts: string[] = [];
  let used = 0;
  for (const entry of ordered) {
    if (texts.length >= MAX_NOTES_INJECTION_ENTRIES || used + entry.text.length > MAX_NOTES_INJECTION_CHARS) break;
    texts.push(`- ${entry.text}`);
    used += entry.text.length;
  }
  if (texts.length === 0) return null;
  return ['### Notes about this space', ...texts].join('\n');
}

/**
 * Format preferences for inclusion in system prompt. `identityName` is the
 * resolved current-space name (see the reader seam above); when absent the
 * Name line is omitted entirely — the model never addresses the user by a
 * name the account does not have. POO-516 V15: `notesScopeKey` selects the
 * CURRENT space's 了解 entries for injection; when absent (or no entries)
 * the output is byte-identical to the pre-POO-516 shape (测试钉死字节对比).
 *
 * POO-260 U-C10（D10）：`legacyNotesFrozen`＝已登录且运营开（与迁移是否完成、
 * 每空间开关是否开都无关）——两个 Notes 常驻段停止输出（唯一主人改为个人
 * 记忆；旧会话因提示词会话内钉死会带旧段直到新开会话，既有行为不改）。
 * 未登录窗口保持 false → 旧通道原样（MEM-41）。设备级 prefs.notes 字段本体
 * 不动（本机保留冻结不清空——卡 :112 细分）；notesByContext 由迁移清空。
 */
/**
 * POO-260 U-C10：旧 Notes 常驻段的冻结判定（单一来源）——已登录（会话带
 * accountId）且运营开。与迁移是否完成、每空间开关是否开都无关（卡 ：112）；
 * 未登录窗口保持 false（MEM-41）。调用方把结果作为
 * `legacyNotesFrozen` 传进 formatPreferencesForPrompt。
 */
export function resolveLegacyNotesFrozen(session?: { accountId?: string | null } | null): boolean {
  if (!session?.accountId) return false;
  return getAdminPersonalMemory();
}

export function formatPreferencesForPrompt(options?: {
  identityName?: string | null
  notesScopeKey?: string
  legacyNotesFrozen?: boolean
}): string {
  const prefs = loadPreferences();

  // Derive language from the app's i18n setting (Appearance > Language).
  // This replaces the old prefs.language field which is now ignored.
  const langCode = (i18n.resolvedLanguage ?? 'en') as LanguageCode;
  const langEntry = LOCALE_REGISTRY[langCode];
  const langName = langEntry?.nativeName ?? 'English';

  const identityName = (options?.identityName ?? '').trim();
  const legacyNotesFrozen = options?.legacyNotesFrozen === true;

  // POO-391: "follow system" is the timezone default, so even users who
  // never touched the profile page must get the computer's system timezone
  // in the prompt for relative times ("tomorrow", "next Monday") to resolve.
  // An explicit timezone always wins; otherwise the system timezone is used;
  // only when there is neither is there any reason to emit the block at all.
  const spaceNotesSection = options?.notesScopeKey && !legacyNotesFrozen
    ? buildSpaceNotesSection((prefs.notesByContext?.[options.notesScopeKey] ?? []) as UserNoteEntry[])
    : null;
  const hasExplicitPreferences = Boolean(
    identityName || prefs.timezone || prefs.location || (prefs.notes && !legacyNotesFrozen) || spaceNotesSection,
  );
  const systemTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (!hasExplicitPreferences && !systemTimezone) {
    return '';
  }

  const lines: string[] = ['## User Preferences - User has explicitly set these preferences, so adhere to them', ''];

  if (identityName) {
    lines.push(`- Name: ${identityName}`);
  }

  if (prefs.timezone) {
    lines.push(`- Timezone: ${prefs.timezone}`);
  } else if (systemTimezone) {
    lines.push(`- Timezone: ${systemTimezone}`);
  }

  if (prefs.location) {
    const loc = prefs.location;
    const parts = [loc.city, loc.region, loc.country].filter(Boolean);
    if (parts.length > 0) {
      lines.push(`- Location: ${parts.join(', ')}`);
    }
  }

  // Always include language so the AI knows which language to respond in.
  // Derived from the Appearance language setting, not the old prefs.language field.
  lines.push(`- Preferred language: ${langName}`);

  if (prefs.notes && !legacyNotesFrozen) {
    lines.push('', '### Notes about this user', prefs.notes);
  }

  if (spaceNotesSection) {
    lines.push('', spaceNotesSection);
  }

  lines.push('');
  return lines.join('\n');
}

/**
 * Format preferences as readable text for display
 */
export function formatPreferencesDisplay(): string {
  const prefs = loadPreferences();

  const lines: string[] = ['**Your Preferences**', ''];

  // Check if any preferences are actually set.
  // POO-487: prefs.name is retired — the display no longer lists it.
  const hasTimezone = !!prefs.timezone;
  const hasLocation = prefs.location && (prefs.location.city || prefs.location.region || prefs.location.country);
  const hasNotes = !!prefs.notes;
  const hasAnyPrefs = hasTimezone || hasLocation || hasNotes;

  lines.push('Your preferences help personalise your experience. The assistant uses these to provide more relevant responses (e.g., timezone for scheduling, language for communication).');
  lines.push('');

  if (!hasAnyPrefs) {
    lines.push('**Status:** Nothing saved yet.');
    lines.push('');
  } else {
    lines.push(`- Timezone: ${prefs.timezone || '(not set)'}`);

    if (hasLocation) {
      const loc = prefs.location!;
      const parts = [loc.city, loc.region, loc.country].filter(Boolean);
      lines.push(`- Location: ${parts.join(', ')}`);
    } else {
      lines.push('- Location: (not set)');
    }

    const displayLangCode = (i18n.resolvedLanguage ?? 'en') as LanguageCode;
    const displayLangEntry = LOCALE_REGISTRY[displayLangCode];
    lines.push(`- Language: ${displayLangEntry?.nativeName ?? 'English'} (via Appearance settings)`);

    if (hasNotes) {
      lines.push('', '**Notes**', prefs.notes!);
    }

    if (prefs.updatedAt) {
      lines.push('', `_Last updated: ${new Date(prefs.updatedAt).toLocaleString()}_`);
    }
    lines.push('');
  }

  lines.push('**How to update:** Just tell the assistant (e.g., "My name is Alex" or "I\'m in London, GMT timezone").');
  lines.push(`**Config file:** \`${PREFERENCES_FILE}\``);

  return lines.join('\n');
}

/**
 * Whether the Co-Authored-By trailer should be included on git commits.
 * Defaults to true when the preference is not explicitly set.
 */
export function getCoAuthorPreference(): boolean {
  const prefs = loadPreferences();
  return prefs.includeCoAuthoredBy !== false;
}
