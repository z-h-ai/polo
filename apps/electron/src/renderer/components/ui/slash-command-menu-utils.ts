// POO-305 D3 — pure helpers for the `/` panel's prompt group, split out of
// slash-command-menu.tsx so tests (and any non-DOM consumer) can use them
// without the component file's import graph (same pattern as
// label-menu-utils.ts). The trigger, the section shape and the CMD-11
// screening live here; rendering stays in the component.

import { matchSearchQuery } from '@polo-ai/shared/search'
import type { SlashSection } from './slash-command-menu'

/** POO-305 D3 (CMD-04): a project prompt row in the slash menu — the name IS
 * the invocation (`/名称`), the description screens alongside it. The row is
 * not a `SlashCommand`: selecting it inserts `/名称 ` at the start of the
 * composer body instead of firing a built-in command. */
export interface SlashPromptItem {
  id: string
  type: 'prompt'
  name: string
  description: string
}

/** POO-305 D3: the slice of a project prompt the slash panel needs. */
export interface SlashPromptTemplate {
  name: string
  description: string
}

/** POO-305 D3 (CMD-12): the prompt group only exists when the project has at
 * least one prompt — an empty or unavailable directory renders no group. */
export function buildPromptTemplatesSection(promptTemplates: ReadonlyArray<SlashPromptTemplate>): SlashSection {
  return {
    id: 'prompts',
    label: 'Prompts',
    labelKey: 'commands.sectionPrompts',
    items: promptTemplates.map(prompt => ({
      id: `prompt:${prompt.name}`,
      type: 'prompt' as const,
      name: prompt.name,
      description: prompt.description,
    })),
  }
}

/**
 * POO-305 D3: the `/` trigger accepts Han characters and `-` besides `\w` —
 * Chinese names must open the panel (`/整`). Everything else (built-in
 * behavior, \w prefix semantics) is unchanged (CMD-09).
 */
export const SLASH_TRIGGER_PATTERN = /(?:^|\s)\/([\p{Script=Han}\w-]*)$/u

/** The filter text after `/` when the caret sits on an open trigger, else null. */
export function matchSlashTrigger(textBeforeCursor: string): string | null {
  const match = SLASH_TRIGGER_PATTERN.exec(textBeforeCursor)
  return match ? match[1] || '' : null
}

/** POO-305 D3/D8 (CMD-11): prompt rows match by name (verbatim → initials →
 * full pinyin) and description (verbatim). Re-exported here so the panel and
 * its tests agree on the exact same predicate. */
export function matchPromptRow(filter: string, item: SlashPromptItem): boolean {
  return matchSearchQuery(filter, { name: item.name, description: item.description }).matched
}
