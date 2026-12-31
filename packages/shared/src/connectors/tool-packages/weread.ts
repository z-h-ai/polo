/**
 * POO-635 首批 #12 — 微信读书 (WeRead): the third-party ChenyqThu project
 * (递补进位，卡面标注来源). stdio via npx — the npm package mcp-server-weread
 * 0.2.2 is the registry-verified build of ChenyqThu/mcp-server-weread, and
 * its README documents the WEREAD_COOKIE environment variable (direct-cookie
 * mode), so the auth is apikey via env injection.
 */

import type { ToolConnectorPackage } from '../tool-package'

export const WEREAD_TOOL_PACKAGE: ToolConnectorPackage = {
  id: 'weread',
  nameKey: 'connector.tool.weread.name',
  taglineKey: 'connector.tool.weread.tagline',
  icon: 'book-open',
  trust: { origin: 'third-party', sourceNoteKey: 'connector.tool.weread.sourceNote' },
  capabilities: { data: true, messaging: false },
  auth: {
    kind: 'apikey',
    fields: [
      {
        id: 'cookie',
        labelKey: 'connector.tool.weread.fields.cookie.label',
        placeholderKey: 'connector.tool.weread.fields.cookie.placeholder',
        required: true,
        secret: true,
      },
    ],
    injections: [{ kind: 'env', fieldId: 'cookie', name: 'WEREAD_COOKIE' }],
  },
  endpoint: {
    kind: 'stdio',
    command: 'npx',
    args: ['-y', 'mcp-server-weread@0.2.2'],
    pinVersion: '0.2.2',
  },
  probe: {
    status: 'pending',
    note: '第三方 ChenyqThu（卡面标注）；stdio npx + WEREAD_COOKIE 注入来自上游 README（npm mcp-server-weread 0.2.2，2026-12-31 注册表核实）；POO-635 卡 E 真连核实',
  },
}
