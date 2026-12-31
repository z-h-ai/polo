/**
 * POO-635 首批 #5 — 轻流 (Qingflow): DECLARED BUT NOT LISTED (主卡定盘：
 * 一期不上架，声明保留；递补顺位从轻流开始). The WorkBuddy cache ships the
 * server source (pyproject.toml: qingflow-mcp 1.0.11; npm package.json:
 * @qingflow-tech/qingflow-app-user-mcp) and the token schema (an mcp_-
 * prefixed authorization code) — so the auth is apikey via env injection.
 * The pinned version is the npm-registry-verified one (2026-12-31). The
 * package-level probe keeps it off the market like every unverified seat.
 */

import type { ToolConnectorPackage } from '../tool-package'

export const QINGFLOW_TOOL_PACKAGE: ToolConnectorPackage = {
  id: 'qingflow',
  nameKey: 'connector.tool.qingflow.name',
  taglineKey: 'connector.tool.qingflow.tagline',
  icon: 'workflow',
  trust: { origin: 'official' },
  capabilities: { data: true, messaging: false },
  auth: {
    kind: 'apikey',
    fields: [
      {
        id: 'credential',
        labelKey: 'connector.tool.qingflow.fields.credential.label',
        placeholderKey: 'connector.tool.qingflow.fields.credential.placeholder',
        required: true,
        secret: true,
      },
    ],
    injections: [{ kind: 'env', fieldId: 'credential', name: 'QINGFLOW_CREDENTIAL' }],
  },
  endpoint: {
    kind: 'stdio',
    command: 'npx',
    args: ['-y', '@qingflow-tech/qingflow-app-user-mcp@1.1.43'],
    pinVersion: '1.1.43',
  },
  probe: {
    status: 'pending',
    note: '主卡定盘一期不上架（无 HTTP 端点证据，声明保留不进 LISTED）；stdio 形态与 env 注入名来自 WorkBuddy 缓存 qingflow/（pyproject 1.0.11 + token-schema QINGFLOW_CREDENTIAL）；pin 1.1.43 为 npm 注册表 2026-12-31 核实版本',
  },
}
