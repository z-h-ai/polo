import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import {
  SettingsManager,
  createExtensionRuntime,
  type ResourceLoader,
  type Skill,
} from '@mariozechner/pi-coding-agent';
import { MANAGED_TOOL_UNSUPPORTED } from '../../shared/src/agent/tool-execution-policy.ts';

export type LoadedPiSkill = Skill;

export interface ManagedResourcesOptions {
  bundledSkills?: LoadedPiSkill[];
  appendSystemPrompt?: string[];
}

const MAX_BUNDLED_SKILLS = 32;
const MAX_SKILL_MD_BYTES = 256 * 1024;
const VALID_SLUG = /^[a-z0-9-]+$/;

/** Parse minimal frontmatter name/description for Pi Skill registration without touching global dirs. */
function parseSkillFrontmatter(markdown: string): { name: string; description: string } | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(markdown);
  if (!match || !match[2] || !match[2].trim()) return null;
  const fm = match[1]!;
  const extract = (key: string): string | null => {
    const lineMatch = new RegExp(`^${key}\\s*:\\s*(.+)$`, 'm').exec(fm);
    if (!lineMatch) return null;
    let value = lineMatch[1]!.trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1).trim();
    }
    return value || null;
  };
  const name = extract('name');
  const description = extract('description');
  if (!name || !description) return null;
  return { name, description };
}

/**
 * Safely loads read-only bundled skills from an App's `<bundleDir>/skills/` directory
 * for `app-sandbox` sessions. Never follows symlinks, validates slug syntax, caps count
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
    if (!VALID_SLUG.test(slug)) continue;
    const skillDir = join(rootReal, slug);
    try {
      const dirStat = lstatSync(skillDir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
      const skillFile = join(skillDir, 'SKILL.md');
      const fileStat = lstatSync(skillFile);
      if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.size <= 0 || fileStat.size > MAX_SKILL_MD_BYTES) {
        continue;
      }
      const md = readFileSync(skillFile, 'utf8');
      const meta = parseSkillFrontmatter(md);
      if (!meta) continue;
      skills.push({
        name: meta.name,
        description: meta.description,
        filePath: skillFile,
        baseDir: skillDir,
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
