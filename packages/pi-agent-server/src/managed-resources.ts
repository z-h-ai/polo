import { closeSync, constants, lstatSync, openSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import {
  SettingsManager,
  createExtensionRuntime,
  type ResourceLoader,
  type Skill,
} from '@mariozechner/pi-coding-agent';
import { MANAGED_TOOL_UNSUPPORTED } from '../../shared/src/agent/tool-execution-policy.ts';
import {
  isValidSkillSlug,
  readValidatedSkillMetadata,
  validatePortableSkillContent,
} from '../../shared/src/creator-skills/skill-content.ts';

export type LoadedPiSkill = Skill;

export interface ManagedResourcesOptions {
  bundledSkills?: LoadedPiSkill[];
  appendSystemPrompt?: string[];
}

const MAX_BUNDLED_SKILLS = 32;
const MAX_SKILL_MD_BYTES = 256 * 1024;
const READ_ONLY_NOFOLLOW = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

/**
 * Safely loads read-only bundled skills from an App's `<bundleDir>/skills/` directory
 * for `app-sandbox` sessions. Never follows symlinks (lstat + O_NOFOLLOW + realpath containment),
 * validates slug syntax and SKILL.md via `validatePortableSkillContent`, caps count
 * at 32 and per-file size at 256 KiB.
 */
export function loadSandboxedBundledSkills(bundledSkillsDir: string): LoadedPiSkill[] {
  let rootReal: string;
  try {
    const rootStat = lstatSync(bundledSkillsDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];
    rootReal = realpathSync(bundledSkillsDir);
  } catch {
    return [];
  }

  let entries: string[];
  try {
    entries = readdirSync(rootReal).sort();
  } catch {
    return [];
  }

  const skills: LoadedPiSkill[] = [];
  for (const slug of entries) {
    if (skills.length >= MAX_BUNDLED_SKILLS) break;
    if (slug.startsWith('.') || !isValidSkillSlug(slug)) continue;
    const skillDir = join(rootReal, slug);
    try {
      const dirStat = lstatSync(skillDir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
      const realSkillDir = realpathSync(skillDir);
      if (!realSkillDir.startsWith(rootReal + sep)) continue;

      const skillFile = join(realSkillDir, 'SKILL.md');
      const fileStat = lstatSync(skillFile);
      if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.size <= 0 || fileStat.size > MAX_SKILL_MD_BYTES) {
        continue;
      }
      const realSkillFile = realpathSync(skillFile);
      if (!realSkillFile.startsWith(realSkillDir + sep)) continue;

      let rawBytes: Buffer;
      const fd = openSync(skillFile, READ_ONLY_NOFOLLOW);
      try {
        rawBytes = readFileSync(fd);
      } finally {
        closeSync(fd);
      }
      if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_SKILL_MD_BYTES) continue;

      const md = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
      const validation = validatePortableSkillContent(md, slug);
      if (!validation.valid) continue;
      const parsed = readValidatedSkillMetadata(md, slug);
      if (!parsed) continue;

      skills.push({
        name: parsed.metadata.name,
        description: parsed.metadata.description,
        filePath: skillFile,
        baseDir: realSkillDir,
        sourceInfo: {
          path: skillFile,
          source: 'bundled',
          scope: 'project',
          origin: 'top-level',
          baseDir: rootReal,
        },
        disableModelInvocation: false,
      });
    } catch {
      continue;
    }
  }
  return skills;
}

/** Never instantiate DefaultResourceLoader: even noExtensions resolves packages.
 * The host supplies its normal system prompt; cwd text cannot install resources. */
export function managedResources(options?: ManagedResourcesOptions) {
  const extensions = { extensions: [], errors: [], runtime: createExtensionRuntime() };
  const skills = options?.bundledSkills ? [...options.bundledSkills] : [];
  const appendSystemPrompt = options?.appendSystemPrompt
    ? [...options.appendSystemPrompt]
    : [MANAGED_TOOL_UNSUPPORTED];
  const resourceLoader: ResourceLoader = {
    getExtensions: () => extensions,
    getSkills: () => ({ skills, diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => undefined,
    getAppendSystemPrompt: () => appendSystemPrompt,
    extendResources: () => { throw new Error(MANAGED_TOOL_UNSUPPORTED); },
    reload: async () => {},
  };
  return { settingsManager: SettingsManager.inMemory(), resourceLoader };
}
