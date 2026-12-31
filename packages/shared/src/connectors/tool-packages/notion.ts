/**
 * POO-635 首批 #14 — Notion: official hosted. Endpoint copied verbatim from
 * the verified WorkBuddy marketplace cache (connectors/notion/mcp.json).
 * The hosted Notion MCP is oauth (POO-635: P0 首试席); the endpoint answers
 * 401 without a token (probed 2026-12-31).
 */

import type { ToolConnectorPackage } from '../tool-package'

export const NOTION_TOOL_PACKAGE: ToolConnectorPackage = {
  id: 'notion',
  nameKey: 'connector.tool.notion.name',
  taglineKey: 'connector.tool.notion.tagline',
  icon: 'library',
  trust: { origin: 'official' },
  capabilities: { data: true, messaging: false },
  auth: { kind: 'oauth' },
  endpoint: { kind: 'http', url: 'https://mcp.notion.com/mcp' },
  probe: {
    status: 'pending',
    note: '端点已核实（WorkBuddy 缓存 notion/mcp.json）；官方托管 MCP 为 oauth（主卡 P0 首试）；2026-12-31 无凭据试探 401；POO-635 卡 E 真连后翻 verified',
  },
}
