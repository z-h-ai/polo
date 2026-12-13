import type { ValidatedSkillMetadata } from './skill-content.ts';
export type CreatorArtifactType = 'web_app' | 'skill';
export type CreatorArtifactStatus = 'draft' | 'published' | 'archived';
export type CreatorArtifactVersionStatus = 'upload_pending' | 'uploaded' | 'validating' | 'validation_failed' | 'validated' | 'published' | 'revoked' | 'expired';
export interface SkillArchivePolicy {
    version: string;
    maxArchiveBytes: number;
    maxFileCount: number;
    maxFileBytes: number;
    maxExpandedBytes: number;
}
export declare const DEFAULT_SKILL_ARCHIVE_POLICY: SkillArchivePolicy;
export declare const HARD_SKILL_ARCHIVE_POLICY: SkillArchivePolicy;
/**
 * Hard ceiling for web_app (Generative UI canvas) bundles, following the
 * HARD_SKILL_ARCHIVE_POLICY pattern: hardcoded client-side, admin policy can
 * only tighten. `maxBundleBytes` mirrors GENERATE_APP_MAX_HTML_BYTES in
 * @polo-ai/session-tools-core (the generation path enforces the same 512KB
 * cap; that leaf package cannot import this one, so the pair is guarded by
 * tests on both sides). One self-contained index.html per bundle, hence
 * maxFileCount 1.
 */
export interface WebAppBundlePolicy {
    version: string;
    maxBundleBytes: number;
    maxFileCount: number;
}
export declare const HARD_WEBAPP_BUNDLE_POLICY: WebAppBundlePolicy;
export interface CreatorArtifact {
    id: string;
    organizationId: string;
    type: CreatorArtifactType;
    slug: string;
    name?: string;
    summary?: string;
    displayIcon?: {
        kind: 'emoji';
        value: string;
    } | {
        kind: 'image';
        url: string;
    };
    status: CreatorArtifactStatus;
    latestPublishedVersion?: string;
    createdByUserId: string;
    createdAt: string;
    updatedAt: string;
    archivedAt?: string;
    archivedByUserId?: string;
}
export interface CreatorArtifactVersion {
    id: string;
    artifactId: string;
    version: string;
    changelog?: string;
    status: CreatorArtifactVersionStatus;
    archiveChecksum?: string;
    contentDigest?: string;
    sizeBytes?: number;
    createdAt: string;
    publishedAt?: string;
    publishedByUserId?: string;
    revokedAt?: string;
    revokedByUserId?: string;
    revocationReason?: string;
    validationPolicy?: SkillArchivePolicy;
    validatorVersion?: string;
    validatedArchiveChecksum?: string;
    validatedAt?: string;
    metadata?: SkillVersionMetadata;
    validationIssues?: SkillValidationIssue[];
}
/**
 * Upload mutations are manager-only and must bind the response to the exact
 * grant generation. Artifact detail is deliberately typed without this
 * internal concurrency token so a fully redacted Member response remains a
 * valid public DTO.
 */
export interface CreatorArtifactManagerVersion extends CreatorArtifactVersion {
    uploadGeneration: number;
}
export type SkillVersionMetadata = ValidatedSkillMetadata;
export interface SkillValidationIssue {
    code: string;
    severity: 'error' | 'warning';
    path: string;
    field?: string;
    message: string;
    suggestion?: string;
    /** POO-268: measured value behind a size/count gate (bytes or file count). */
    actual?: number;
    /** POO-268: the limit `actual` was compared against, same unit. */
    limit?: number;
}
export interface CreatorArtifactCapability {
    creatorSkillArtifacts: boolean;
}
export interface CreatorArtifactCatalogPage {
    artifacts: CreatorArtifact[];
    nextCursor?: string;
}
export interface CreatorArtifactDetail {
    artifact: CreatorArtifact;
    versions: CreatorArtifactVersion[];
    selectedVersion?: string;
    skillContent?: string;
    fileTree?: CreatorSkillFileNode[];
    reference?: {
        path: string;
        content?: string;
        downloadUrl?: string;
    };
}
export interface CreatorSkillFileNode {
    path: string;
    size: number;
    sha256?: string;
}
export interface CreateCreatorArtifactInput {
    organizationId: string;
    type: 'skill';
    slug: string;
    idempotencyKey: string;
}
export interface CreateCreatorArtifactVersionInput {
    organizationId: string;
    artifactId: string;
    version: string;
    changelog?: string;
    idempotencyKey: string;
}
export interface CreatorSkillUploadGrant {
    method: 'PUT';
    url: string;
    headers?: Record<string, string>;
    expiresAt: string;
    uploadGeneration: number;
    expectedSizeBytes: number;
    expectedArchiveChecksum: string;
}
export interface CreatorSkillManifestEntry {
    path: string;
    size: number;
    sha256: string;
}
export interface CreatorSkillDownloadGrant {
    artifactId: string;
    organizationId: string;
    slug: string;
    version: string;
    url: string;
    expiresAt: string;
    archiveChecksum: string;
    contentDigest: string;
    manifest: CreatorSkillManifestEntry[];
    validationPolicy: SkillArchivePolicy;
}
/** Main-owned canonical source; never derived from a package slug or organization. */
export interface CanonicalSkillSource {
    accountId: string;
    productSpaceId: string;
    subjectKind: 'personal_artifact' | 'enterprise_instance';
    subjectId: string;
    versionId: string;
}
export type CanonicalSkillDownloadGrant = Omit<CreatorSkillDownloadGrant, 'organizationId'> & {
    canonicalSource: CanonicalSkillSource;
    organizationId?: never;
};
export type ManagedSkillDownloadGrant = CreatorSkillDownloadGrant | CanonicalSkillDownloadGrant;
export interface CreatorSkillSafetyStatus {
    artifactId: string;
    version: string;
    archiveChecksum: string;
    status: 'active' | 'revoked' | 'archived';
    safeVersion?: string;
}
export interface CreatorSkillsLedger {
    schemaVersion: 1;
    installed: InstalledCreatorSkill[];
}
export interface InstalledCreatorSkill {
    /** Trusted Main/server admission captured before this native commit. */
    nativeInstallationAdmissionId?: string;
    artifactId: string;
    organizationId?: string;
    canonicalSource?: CanonicalSkillSource;
    slug: string;
    version: string;
    archiveChecksum: string;
    contentDigest: string;
    installedAt: string;
    lastKnownStatus?: 'active' | 'revoked' | 'archived';
    lastCheckedAt?: string;
    ignoredVersion?: string;
}
export type LegacyInstalledCreatorSkill = InstalledCreatorSkill & {
    organizationId: string;
    canonicalSource?: never;
};
export type CanonicalInstalledSkill = InstalledCreatorSkill & {
    organizationId?: never;
    canonicalSource: CanonicalSkillSource;
};
export type CreatorSkillOperationStage = 'download' | 'validate' | 'prepare' | 'commit' | 'refresh';
export interface CreatorSkillOperationProgress {
    operationId: string;
    workspaceId: string;
    slug: string;
    stage: CreatorSkillOperationStage;
    percent: number;
    cancellable: boolean;
}
export type CreatorSkillInstallConflict = 'workspace_skill' | 'global_skill' | 'different_artifact' | 'local_changes';
export interface CreatorSkillInstallIdentity {
    source: 'creator_space' | 'workspace' | 'global';
    slug: string;
    artifactId?: string;
    organizationId?: string;
    version?: string;
}
export interface CreatorSkillConflictDetails {
    existing: CreatorSkillInstallIdentity[];
    incoming: CreatorSkillInstallIdentity;
}
export interface CreatorSkillInstallInput {
    workspaceId: string;
    /** Server-derived project directory; never accepted from renderer RPC input. */
    workingDirectory?: string;
    operationId: string;
    grant: ManagedSkillDownloadGrant;
    replaceExisting?: boolean;
    confirmGlobalOverride?: boolean;
    backupLocalChanges?: boolean;
}
export type CreatorSkillInstallRpcInput = Omit<CreatorSkillInstallInput, 'workingDirectory'>;
export type CreatorSkillOperationResult = {
    success: true;
    operationId: string;
    installed?: InstalledCreatorSkill;
    detached?: boolean;
    forceDeleteCredential?: string;
} | {
    success: false;
    operationId: string;
    errorCode: string;
    stage: CreatorSkillOperationStage;
    message?: string;
    path?: string;
    conflicts?: CreatorSkillInstallConflict[];
    conflictDetails?: CreatorSkillConflictDetails;
    diagnostic: string;
    retryable: boolean;
};
export type CreatorSkillBackupOperation = 'modified_update' | 'update_safety_snapshot' | 'clean_uninstall_snapshot' | 'concurrent_recreation';
export interface CreatorSkillBackup {
    backupId: string;
    slug: string;
    createdAt: string;
    sizeBytes: number;
    operation: CreatorSkillBackupOperation;
    version?: string;
}
