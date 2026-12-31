/**
 * POO-635 首批 #7 — 腾讯位置服务 (Tencent LBS): Tencent-official,
 * marketplace-listed. The endpoint was probed live on 2026-12-31 —
 * https://mcp.map.qq.com/mcp answers 401 without a key, proving the endpoint
 * exists and requires a key. The LBS platform's classic `key` query
 * parameter is the candidate injection (http seats may inject via query);
 * card E verifies the real shape.
 */

import type { ToolConnectorPackage } from '../tool-package'

export const TENCENT_LBS_TOOL_PACKAGE: ToolConnectorPackage = {
  id: 'tencent-lbs',
  nameKey: 'connector.tool.tencent-lbs.name',
  taglineKey: 'connector.tool.tencent-lbs.tagline',
  icon: 'map-pin',
  trust: { origin: 'official' },
  capabilities: { data: true, messaging: false },
  auth: {
    kind: 'apikey',
    fields: [
      {
        id: 'apiKey',
        labelKey: 'connector.tool.tencent-lbs.fields.apiKey.label',
        placeholderKey: 'connector.tool.tencent-lbs.fields.apiKey.placeholder',
        required: true,
        secret: true,
      },
    ],
    injections: [{ kind: 'query', fieldId: 'apiKey', name: 'key' }],
  },
  endpoint: { kind: 'http', url: 'https://mcp.map.qq.com/mcp' },
  probe: {
    status: 'pending',
    note: '端点 2026-12-31 实测 401（要求鉴权）；query key 注入位为候选（位置服务平台惯例），待 POO-635 卡 E 真连核实',
  },
}
