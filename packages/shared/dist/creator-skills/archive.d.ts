import { type CreatorSkillManifestEntry, type SkillArchivePolicy, type SkillValidationIssue, type SkillVersionMetadata } from './types.ts';
export interface CreatorSkillArchiveValidation {
    archiveChecksum: string;
    contentDigest: string;
    manifest: CreatorSkillManifestEntry[];
    metadata: SkillVersionMetadata;
    slug: string;
    warnings: SkillValidationIssue[];
    expandedBytes: number;
}
export declare class CreatorSkillArchiveError extends Error {
    readonly code: 'invalid_skill_archive' | 'skill_validation_failed' | 'archive_policy_exceeded' | 'checksum_mismatch' | 'content_digest_mismatch';
    readonly issues: SkillValidationIssue[];
    constructor(code: CreatorSkillArchiveError['code'], message: string, issues?: SkillValidationIssue[]);
}
export declare function canonicalManifestJson(manifest: CreatorSkillManifestEntry[]): string;
export declare function calculateContentDigest(manifest: CreatorSkillManifestEntry[]): string;
/**
 * Fast renderer/server-core preflight. It reads the ZIP directory only, so it
 * can reject obvious size, path, entry-type, root, and structure problems
 * before upload without pretending to replace the Admin service validation.
 */
export declare function preflightCreatorSkillArchive(args: {
    archivePath: string;
    slug: string;
    policy?: SkillArchivePolicy;
}): Promise<{
    archiveChecksum: string;
    warnings: SkillValidationIssue[];
}>;
export declare function validateCreatorSkillArchive(args: {
    archivePath: string;
    slug?: string;
    destinationRoot?: string;
    policy?: SkillArchivePolicy;
    expectedArchiveChecksum?: string;
    expectedContentDigest?: string;
    expectedManifest?: CreatorSkillManifestEntry[];
}): Promise<CreatorSkillArchiveValidation>;
export declare function scanCreatorSkillDirectory(skillDirectory: string): Promise<{
    manifest: CreatorSkillManifestEntry[];
    contentDigest: string;
}>;
export declare function directorySize(path: string): Promise<number>;
export declare function creatorSkillBackupTimestamp(date?: Date): string;
export declare function inferBackupCreatedAt(path: string): string;
export declare function hasArchiveLikeExtension(path: string): boolean;
export interface ProjectSkillArchivePolicy {
    maxArchiveBytes: number;
    maxFiles: number;
    maxFileBytes: number;
    maxUncompressedBytes: number;
}
export declare const DEFAULT_PROJECT_SKILL_ARCHIVE_POLICY: ProjectSkillArchivePolicy;
export interface ProjectSkillValidatedFile {
    path: string;
    bytes: Uint8Array;
    sizeBytes: number;
    sha256: string;
}
export interface ProjectSkillFilesValidationResult {
    files: ProjectSkillValidatedFile[];
    manifest: CreatorSkillManifestEntry[];
    expandedBytes: number;
    skillMdContent: string;
}
export interface ProjectSkillArchiveExtractionResult extends ProjectSkillFilesValidationResult {
    archiveChecksum: string;
    inferredSlug?: string;
}
/**
 * Validates an in-memory set of relative skill files against the POO-253
 * project skill package rules: safe normalized paths, no duplicates or
 * case/type conflicts, bounded file count/sizes, no nested archives or
 * executable binaries, valid icon.png if present, and a non-empty SKILL.md.
 */
export declare function validateProjectSkillFiles(rawFiles: readonly {
    path: string;
    bytes: Uint8Array;
}[], policyOverrides?: Partial<ProjectSkillArchivePolicy>): ProjectSkillFilesValidationResult;
/**
 * Validates and optionally extracts a project skill ZIP archive into
 * `destinationDir` (the skill's root directory, e.g. `skills/<slug>`).
 * Supports both single-root (`<slug>/SKILL.md`) and flat (`SKILL.md`) ZIP
 * layouts, ignoring macOS/packaging noise (`__MACOSX`, `.DS_Store`).
 */
export declare function extractAndValidateProjectSkillArchive(args: {
    archiveBytes: Uint8Array;
    slug?: string;
    destinationDir?: string;
    expectedArchiveChecksum?: string;
    policy?: Partial<ProjectSkillArchivePolicy>;
}): Promise<ProjectSkillArchiveExtractionResult>;
