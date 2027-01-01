/**
 * POO-566 D4 — request_plan_mode registration surfaces on both backends.
 *
 * The registry filter (session-tools-core) is covered in its own package;
 * here we pin the ADAPTER faces: the Claude adapter registers the tool on an
 * armed turn only (instance._registeredTools seam), the Pi proxy defs
 * mirror the same flag with the mcp__session__ prefix, and the cache key
 * varies with the flag so a mid-session flip rebuilds the toolset.
 */
import { describe, expect, it } from 'bun:test';
import { getSessionToolProxyDefs } from '../backend/pi/session-tool-defs.ts';
import { REQUEST_PLAN_MODE_TOOL_NAME } from '@polo-ai/session-tools-core';
import {
  cleanupSessionScopedTools,
  getSessionScopedTools,
  invalidateAllSessionToolsCaches,
  sessionScopedToolsCacheKey,
} from '../session-scoped-tools.ts';

const PMR_SESSION = 'plan-mode-request-registration-session';

function registeredTools(server: unknown): Record<string, unknown> {
  const instance = (server as { instance?: { _registeredTools?: Record<string, unknown> } }).instance;
  return instance?._registeredTools ?? {};
}

describe('request_plan_mode backend registration (POO-566 D4)', () => {
  it('Claude adapter: absent by default, registered only on an armed turn', () => {
    const bare = registeredTools(getSessionScopedTools(PMR_SESSION, '/tmp/pmr-workspace'));
    expect(Object.keys(bare).includes(REQUEST_PLAN_MODE_TOOL_NAME)).toBe(false);

    const armed = registeredTools(
      getSessionScopedTools(PMR_SESSION, '/tmp/pmr-workspace', undefined, undefined, undefined, {
        allowPlanModeRequest: true,
        allowMemoryTools: false,
      }),
    );
    expect(armed[REQUEST_PLAN_MODE_TOOL_NAME]).toBeDefined();

    cleanupSessionScopedTools(PMR_SESSION);
    invalidateAllSessionToolsCaches();
  });

  it('Pi proxy defs mirror the flag with the session prefix', () => {
    const off = getSessionToolProxyDefs({}).map(d => d.name);
    expect(off.includes(`mcp__session__${REQUEST_PLAN_MODE_TOOL_NAME}`)).toBe(false);

    const on = getSessionToolProxyDefs({ allowPlanModeRequest: true }).map(d => d.name);
    expect(on.includes(`mcp__session__${REQUEST_PLAN_MODE_TOOL_NAME}`)).toBe(true);
  });

  it('the cache key varies with the flag (a flip must rebuild the toolset)', () => {
    const base = {
      sessionId: PMR_SESSION,
      sessionPath: '/tmp/pmr-ws/sessions/pmr',
      allowRequestUserInput: false,
      allowRenderUi: false,
      allowGenerateApp: false,
      allowGoalUpdate: false,
      allowProjectContext: false,
      allowFeishuConnectorTools: false,
      allowDingtalkConnectorTools: false,
      allowWecomConnectorTools: false,
      projectFilesWritable: true,
      allowFileEditAt: false,
      allowProjectAutomations: false,
      allowHostTools: false,
      allowDelegate: false,
      allowChatFileSend: false,
      allowPlanModeRequest: false,
      allowPoloCapabilities: false,
      allowMemoryTools: false,
      renderUiCatalogKey: '',
      // POO-614: the roster key part (delegate unarmed in this fixture → '').
      officialSubAgentsKey: '',
    };
    const off = sessionScopedToolsCacheKey(base);
    const on = sessionScopedToolsCacheKey({ ...base, allowPlanModeRequest: true });
    expect(on).not.toBe(off);
    expect(on).toContain('pmr-1');
    expect(off).toContain('pmr-0');
  });
});
