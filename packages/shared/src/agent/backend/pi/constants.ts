/**
 * Pi Backend Constants
 *
 * Shared constants used by the Pi agent and its event adapter.
 * Extracted here to avoid circular imports between pi-agent.ts and event-adapter.ts.
 */

/**
 * Map Polo AI's `ThinkingLevel` to Pi's `ThinkingLevel`.
 * Pi's ceiling is `xhigh`; Polo AI's `max` saturates there.
 *
 * POO-435 (review R4/F1): the constant itself lives in the zero-runtime-import
 * leaf module `thinking-levels.ts` so the Host LLM worker path can resolve it
 * without importing THIS module (poison-listed by `host-bootstrap.test.ts`).
 * Re-exported here for the session path — the export shape is unchanged.
 */
export { THINKING_TO_PI } from '../../thinking-levels.ts';

/**
 * Map Pi SDK lowercase tool names to PascalCase names used by our permission system.
 * Pi's built-in tools use lowercase names (e.g., 'read', 'bash') but
 * ALWAYS_ALLOWED_TOOLS and shouldAllowToolInMode expect PascalCase (e.g., 'Read', 'Bash').
 *
 * Used by PiAgent (permission enforcement) and PiEventAdapter (tool name normalization).
 */
export const PI_TOOL_NAME_MAP: Record<string, string> = {
  bash: 'Bash',
  read: 'Read',
  write: 'Write',
  edit: 'Edit',
  grep: 'Grep',
  find: 'Find',
  ls: 'Ls',
  // POO-481 (plan Q1-A): the worker's built-in task-list tool maps onto the
  // canonical TodoWrite name so the existing permission system
  // (ALWAYS_ALLOWED_TOOLS) and the renderer's TodoWrite pipeline apply
  // unchanged.
  todo: 'TodoWrite',
  // Additional mappings for possible tool names
  multi_edit: 'MultiEdit',
  web_fetch: 'WebFetch',
  web_search: 'WebSearch',
  notebook_edit: 'NotebookEdit',
  glob: 'Glob',
  task: 'Task',
};
