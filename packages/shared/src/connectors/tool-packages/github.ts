/**
 * POO-635 首批 #13 — GitHub: official. Endpoint copied verbatim from the
 * verified WorkBuddy marketplace cache (connectors/github/mcp.json, trailing
 * slash included). The remote GitHub MCP server is oauth (POO-635: P0 首试
 * 席); the endpoint answers 401 without a token (probed 2026-12-31).
 */

import type { ToolConnectorPackage } from '../tool-package'

export const GITHUB_TOOL_PACKAGE: ToolConnectorPackage = {
  id: 'github',
  nameKey: 'connector.tool.github.name',
  taglineKey: 'connector.tool.github.tagline',
  icon: 'github',
  trust: { origin: 'official' },
  capabilities: { data: true, messaging: false },
  auth: { kind: 'oauth' },
  endpoint: { kind: 'http', url: 'https://api.githubcopilot.com/mcp/' },
  probe: {
    status: 'pending',
    note: '端点已核实（WorkBuddy 缓存 github/mcp.json）；官方远程 MCP 为 oauth（主卡 P0 首试）；2026-12-31 无凭据试探 401；POO-635 卡 E 真连后翻 verified',
  },
}
