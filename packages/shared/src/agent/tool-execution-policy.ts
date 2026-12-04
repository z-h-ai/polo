/** Internal authority supplied by the verified desktop-managed CLI bootstrap or App SDK sandbox. */
export type ToolExecutionPolicy = 'managed-file-only' | 'app-sandbox';
export const MANAGED_TOOL_UNSUPPORTED = 'POLO_MANAGED_TOOL_UNSUPPORTED: Polo CLI supports AI and Read/Write/Edit/Ls; Shell, scripts, MCP/Source and Skill execution are unavailable.';
export const APP_SANDBOX_TOOL_UNSUPPORTED = 'POLO_APP_SANDBOX_TOOL_UNSUPPORTED: App sandbox supports only sandboxed Read/Write/Edit/Ls and host-allowlisted proxy tools; Shell, grep, find, web tools and global extensions are unavailable.';
export function isManagedFileTool(name: string): boolean {
  return ['read', 'write', 'edit', 'ls'].includes(name.toLowerCase());
}
