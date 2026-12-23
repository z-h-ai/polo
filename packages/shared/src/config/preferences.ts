import { existsSync, writeFileSync } from 'fs';
import { join } from 'path';
import { ensureConfigDir } from './storage.ts';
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
 * Format preferences for inclusion in system prompt. `identityName` is the
 * resolved current-space name (see the reader seam above); when absent the
 * Name line is omitted entirely — the model never addresses the user by a
 * name the account does not have.
 */
export function formatPreferencesForPrompt(options?: { identityName?: string | null }): string {
  const prefs = loadPreferences();

  // Derive language from the app's i18n setting (Appearance > Language).
  // This replaces the old prefs.language field which is now ignored.
  const langCode = (i18n.resolvedLanguage ?? 'en') as LanguageCode;
  const langEntry = LOCALE_REGISTRY[langCode];
  const langName = langEntry?.nativeName ?? 'English';

  const identityName = (options?.identityName ?? '').trim();

  // POO-391: "follow system" is the timezone default, so even users who
  // never touched the profile page must get the computer's system timezone
  // in the prompt for relative times ("tomorrow", "next Monday") to resolve.
  // An explicit timezone always wins; otherwise the system timezone is used;
  // only when there is neither is there any reason to emit the block at all.
  const hasExplicitPreferences = Boolean(
    identityName || prefs.timezone || prefs.location || prefs.notes,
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

  if (prefs.notes) {
    lines.push('', '### Notes about this user', prefs.notes);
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
