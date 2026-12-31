/**
 * POO-635 首批 #15 — MySQL: a third-party open-source server, stdio with a
 * version pinned for client distribution (pin 版本随客户端分发，卡面标注来源).
 * The npm package @benborla29/mcp-server-mysql 2.0.9 is registry-verified
 * (2026-12-31) and its README documents the connection environment variables
 * (MYSQL_HOST/MYSQL_PORT/MYSQL_USER/MYSQL_PASS/MYSQL_DB), so the auth is
 * apikey with one field per env injection.
 */

import type { ToolConnectorPackage } from '../tool-package'

const FIELD_KEY_BASE = 'connector.tool.mysql.fields'

export const MYSQL_TOOL_PACKAGE: ToolConnectorPackage = {
  id: 'mysql',
  nameKey: 'connector.tool.mysql.name',
  taglineKey: 'connector.tool.mysql.tagline',
  icon: 'database',
  trust: { origin: 'third-party', sourceNoteKey: 'connector.tool.mysql.sourceNote' },
  capabilities: { data: true, messaging: false },
  auth: {
    kind: 'apikey',
    fields: [
      { id: 'host', labelKey: `${FIELD_KEY_BASE}.host.label`, placeholderKey: `${FIELD_KEY_BASE}.host.placeholder`, required: true, secret: false },
      { id: 'port', labelKey: `${FIELD_KEY_BASE}.port.label`, placeholderKey: `${FIELD_KEY_BASE}.port.placeholder`, required: true, secret: false },
      { id: 'user', labelKey: `${FIELD_KEY_BASE}.user.label`, placeholderKey: `${FIELD_KEY_BASE}.user.placeholder`, required: true, secret: false },
      { id: 'password', labelKey: `${FIELD_KEY_BASE}.password.label`, placeholderKey: `${FIELD_KEY_BASE}.password.placeholder`, required: true, secret: true },
      { id: 'database', labelKey: `${FIELD_KEY_BASE}.database.label`, placeholderKey: `${FIELD_KEY_BASE}.database.placeholder`, required: true, secret: false },
    ],
    injections: [
      { kind: 'env', fieldId: 'host', name: 'MYSQL_HOST' },
      { kind: 'env', fieldId: 'port', name: 'MYSQL_PORT' },
      { kind: 'env', fieldId: 'user', name: 'MYSQL_USER' },
      { kind: 'env', fieldId: 'password', name: 'MYSQL_PASS' },
      { kind: 'env', fieldId: 'database', name: 'MYSQL_DB' },
    ],
  },
  endpoint: {
    kind: 'stdio',
    command: 'npx',
    args: ['-y', '@benborla29/mcp-server-mysql@2.0.9'],
    pinVersion: '2.0.9',
  },
  probe: {
    status: 'pending',
    note: '第三方开源服务（卡面标注）；stdio npx + MYSQL_* env 注入来自上游 README（npm @benborla29/mcp-server-mysql 2.0.9，2026-12-31 注册表核实）；POO-635 卡 E 真连核实',
  },
}
