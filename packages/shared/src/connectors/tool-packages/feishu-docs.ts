/**
 * POO-635 首批 #8 — 飞书文档 (Feishu Docs): the official Lark OpenAPI MCP
 * (larksuite/lark-openapi-mcp), stdio via npx. The npm scope/package and the
 * pinned version are registry-verified (2026-12-31: @larksuiteoapi/lark-mcp
 * 0.5.1). The server takes app credentials on the command line in the
 * official README examples — env injection with candidate names APP_ID /
 * APP_SECRET is declared here (主卡：飞书 npx 变量名待实现期验证)；card E
 * confirms the real channel (env vs wrapper args).
 */

import type { ToolConnectorPackage } from '../tool-package'

export const FEISHU_DOCS_TOOL_PACKAGE: ToolConnectorPackage = {
  id: 'feishu-docs',
  nameKey: 'connector.tool.feishu-docs.name',
  taglineKey: 'connector.tool.feishu-docs.tagline',
  icon: 'pen-line',
  trust: { origin: 'official' },
  capabilities: { data: true, messaging: false },
  auth: {
    kind: 'apikey',
    fields: [
      {
        id: 'appId',
        labelKey: 'connector.tool.feishu-docs.fields.appId.label',
        placeholderKey: 'connector.tool.feishu-docs.fields.appId.placeholder',
        required: true,
        secret: false,
      },
      {
        id: 'appSecret',
        labelKey: 'connector.tool.feishu-docs.fields.appSecret.label',
        placeholderKey: 'connector.tool.feishu-docs.fields.appSecret.placeholder',
        required: true,
        secret: true,
      },
    ],
    injections: [
      { kind: 'env', fieldId: 'appId', name: 'APP_ID' },
      { kind: 'env', fieldId: 'appSecret', name: 'APP_SECRET' },
    ],
  },
  endpoint: {
    kind: 'stdio',
    command: 'npx',
    args: ['-y', '@larksuiteoapi/lark-mcp@0.5.1'],
    pinVersion: '0.5.1',
  },
  probe: {
    status: 'pending',
    note: 'stdio 形态来自主卡（官方 larksuite/lark-openapi-mcp，npx）；pin 0.5.1 为 npm 注册表 2026-12-31 核实版本；app 凭据走 env 为候选（官方 README 用命令行参数，注入通道待 POO-635 卡 E 核实）',
  },
}
