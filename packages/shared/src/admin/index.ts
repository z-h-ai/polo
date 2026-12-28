export * from './types.ts';
export * from './schemas.ts';
export * from './semver.ts';
export * from './context-key.ts';
export * from './authorization-failure.ts';
export * from './failure-class.ts';
export * from './creator-app-publishing.ts';
export * from './product-spaces.ts';
export * from './member-circles.ts';
export { getAppCatalogApps } from './app-catalog-view.ts';
export {
  AdminClient,
  getSafeAdminErrorMessage,
  // POO-224 K5: the main process injects the desktop identity once; the
  // header names and the trace-id shape are exported so wiring, the
  // diagnostics package and tests reference one spelling. The classifier
  // tells the wiring which segment was refused when the injection fails.
  setAdminClientIdentity,
  // POO-437: the injected identity read back — the per-turn timing records
  // stamp the app version and platform from this one source.
  getAdminClientIdentity,
  classifyAdminClientIdentity,
  ADMIN_CLIENT_IDENTITY_HEADER_NAME,
  ADMIN_TRACE_ID_HEADER_NAME,
  ADMIN_TRACE_ID_PATTERN,
} from './client.ts';
export type { AdminClientTokenStore, AdminClientIdentity, AdminClientIdentityRejection } from './client.ts';
export {
  getCachedAppCatalog,
  denyCachedAppCatalogAuthorization,
  denyCachedAppCatalogAuthorizationForAccount,
  saveAppCatalog,
  listCachedAppCatalogs,
  getAppCatalogCachePath,
} from './app-catalog-cache.ts';
export {
  denyAppCatalogAccessForAccount,
  getAppCatalogAccessMode,
  isAppCatalogAccessDeniedForAccount,
  resetAppCatalogAccessModesForTests,
  resumeAppCatalogAccessForAccount,
  setAppCatalogAccessMode,
  type AppCatalogAccessMode,
} from './app-catalog-access.ts';
export * from './native-installations-contract.ts';
export * from './skill-turn-contract.ts';
export * from './project-skills-contract.ts';
export * from './project-automations-contract.ts';
export * from './me-profile.ts';
export * from './delegate-policy.ts';
export * from './compaction-automation.ts';
