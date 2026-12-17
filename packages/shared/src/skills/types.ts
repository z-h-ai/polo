/**
 * Skills Types
 *
 * Type definitions for workspace skills.
 * Skills are specialized instructions that extend Claude's capabilities.
 */

/**
 * Skill metadata from SKILL.md YAML frontmatter
 */
export interface SkillMetadata {
  /** Display name for the skill */
  name: string;
  /** Brief description shown in skill list */
  description: string;
  /** Optional file patterns that trigger this skill */
  globs?: string[];
  /** Optional tools to always allow when skill is active */
  alwaysAllow?: string[];
  /**
   * Optional icon - emoji or URL only.
   * - Emoji: rendered directly in UI (e.g., "🔧")
   * - URL: auto-downloaded to icon.{ext} file
   * Note: Relative paths and inline SVG are NOT supported.
   */
  icon?: string;
  /** Optional source slugs to auto-enable when this skill is invoked */
  requiredSources?: string[];
}

/**
 * Source of a loaded skill.
 * `bundled` is the read-only app-shipped tier with the lowest priority;
 * every user-controlled tier (global < workspace < project) overrides it by slug.
 */
export type SkillSource = 'bundled' | 'global' | 'workspace' | 'project';

/**
 * Plugin name for project-level and global skills.
 *
 * The SDK derives plugin names from `path.basename()` of the registered plugin
 * directory. Both `{project}/.agents/` and `~/.agents/` share the basename
 * `.agents`, so skills from either tier resolve to `.agents:skillSlug`.
 */
export const AGENTS_PLUGIN_NAME = '.agents';

/**
 * The single built-in skill that appears in the callable skill catalog and the
 * project skills page as a read-only "system" skill (POO-403). The other
 * bundled skills stay hidden from those surfaces.
 */
export const SYSTEM_SKILL_CREATOR_SLUG = 'polo-skill-creator';

/**
 * A loaded skill with parsed content
 */
export interface LoadedSkill {
  /** Directory name (slug) */
  slug: string;
  /** Parsed metadata from YAML frontmatter */
  metadata: SkillMetadata;
  /** Full SKILL.md content (without frontmatter) */
  content: string;
  /** Absolute path to icon file if exists */
  iconPath?: string;
  /** Absolute path to skill directory */
  path: string;
  /** Where this skill was loaded from */
  source: SkillSource;
  /** Creator Space provenance and last-known safety state, when managed. */
  creatorInstallation?: import('../creator-skills/types.ts').LegacyInstalledCreatorSkill;
  /** Native canonical provenance; listing is never a grant for a subsequent call. */
  canonicalInstallation?: import('../creator-skills/types.ts').CanonicalInstalledSkill;
  /** Enterprise project skill provenance (POO-253); projected read-only under the project store root. */
  projectSkill?: {
    id: string;
    projectId: string;
    checksum: string;
  };
  /** Renderer-only status of the most recent live safety check. */
  creatorSafetyCheckStatus?: 'checking' | 'ok' | 'failed';
}
