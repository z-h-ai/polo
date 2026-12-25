import { describe, it, expect } from 'bun:test';
import {
  SESSION_BACKEND_TOOL_NAMES,
  getSessionToolDefs,
  type SessionToolFilterOptions,
} from '@polo-ai/session-tools-core';
import { PI_BACKEND_SESSION_TOOL_NAMES } from '../../pi-agent.ts';
import { CLAUDE_BACKEND_SESSION_TOOL_NAMES, getSessionScopedTools } from '../../session-scoped-tools.ts';
import { getSessionToolProxyDefs } from './session-tool-defs.ts';
import { FEATURE_FLAGS } from '../../../feature-flags.ts';

/** The installed SDK keeps the registered tools on `instance._registeredTools`
 * keyed by bare tool name (same seam as project-automations-visibility.test.ts
 * and assistant-host-tools-routing.test.ts). */
function claudeRegisteredTools(server: unknown): Record<string, unknown> {
  const instance = (server as { instance?: { _registeredTools?: Record<string, unknown> } }).instance;
  return instance?._registeredTools ?? {};
}

describe('Pi backend session tool parity', () => {
  it('implements all backend-mode session tools from core registry', () => {
    const missing = [...SESSION_BACKEND_TOOL_NAMES].filter(
      (toolName) => !PI_BACKEND_SESSION_TOOL_NAMES.has(toolName),
    );

    expect(missing).toEqual([]);
  });

  it('POO-503: declares the three automations_* tools (dispatch parity with Claude)', () => {
    // The visible surface follows the delegation facade
    // (allowProjectAutomations), but the DISPATCH side must declare all three
    // on both backends so a facade-stamped session can call them.
    for (const toolName of ['automations_create', 'automations_update', 'automations_set_enabled']) {
      expect(SESSION_BACKEND_TOOL_NAMES.has(toolName)).toBe(true);
      expect(PI_BACKEND_SESSION_TOOL_NAMES.has(toolName)).toBe(true);
    }
  });

  it('POO-533 (B2): declares delegate on BOTH backend parity lists', () => {
    // The canonical registry declares delegate as a backend tool, so BOTH
    // parity guards must know the name — the Claude guard throws at session
    // creation without it (B2). The Claude adapter does not yet pass
    // allowDelegate (card 5 wires it), so the tool stays invisible there;
    // this only keeps the guard quiet.
    expect(SESSION_BACKEND_TOOL_NAMES.has('delegate')).toBe(true);
    expect(PI_BACKEND_SESSION_TOOL_NAMES.has('delegate')).toBe(true);
    expect(CLAUDE_BACKEND_SESSION_TOOL_NAMES.has('delegate')).toBe(true);
  });

  it('POO-533 (fail-closed): delegate is NOT visible without allowDelegate', () => {
    const names = getSessionToolDefs({}).map((d) => d.name);
    expect(names).not.toContain('delegate');
    const proxyNames = getSessionToolProxyDefs({}).map((d) => d.name);
    expect(proxyNames).not.toContain('mcp__session__delegate');
  });
});

/**
 * Full-visibility flag matrix: every SessionToolFilterOptions visibility flag
 * armed at once. Both backends are fed this IDENTICAL matrix so the comparison
 * below isolates the proxy forward chain (session-tool-defs.ts) from the
 * canonical filter (session-tools-core tool-defs.ts).
 *
 * includeDeveloperFeedback is pinned to the process-level FEATURE_FLAGS value
 * because the Pi proxy hard-codes it (it is not a per-turn flag) — mirroring it
 * here keeps both sides on the same axis whichever way the toggle points.
 */
const ALL_VISIBILITY_FLAGS_ON: SessionToolFilterOptions = {
  includeDeveloperFeedback: FEATURE_FLAGS.developerFeedback,
  allowRequestUserInput: true,
  allowRenderUi: true,
  allowGenerateApp: true,
  allowGoalUpdate: true,
  allowProjectContext: true,
  allowFeishuConnectorTools: true,
  allowFolderConnectorTools: true,
  allowDingtalkConnectorTools: true,
  allowWecomConnectorTools: true,
  projectFilesWritable: true,
  allowFileEditAt: true,
  allowHostTools: true,
  includeLoadTools: true,
  includeUseTool: true,
  allowDelegate: true,
};

const SESSION_TOOL_PREFIX = 'mcp__session__';

function stripProxyPrefix(names: readonly string[]): Set<string> {
  return new Set(
    names.map((n) => (n.startsWith(SESSION_TOOL_PREFIX) ? n.slice(SESSION_TOOL_PREFIX.length) : n)),
  );
}

describe('goal_update Pi proxy visibility (POO-134 regression)', () => {
  it('registers mcp__session__goal_update when allowGoalUpdate is on', () => {
    const proxyNames = new Set(
      getSessionToolProxyDefs(ALL_VISIBILITY_FLAGS_ON).map((d) => d.name),
    );
    expect(proxyNames.has(`${SESSION_TOOL_PREFIX}goal_update`)).toBe(true);
  });
});

describe('Pi proxy defs vs canonical defs parity (full-visibility matrix)', () => {
  it('exposes the exact same session tool name set under the identical flag matrix', () => {
    const proxyNames = stripProxyPrefix(
      getSessionToolProxyDefs(ALL_VISIBILITY_FLAGS_ON).map((d) => d.name),
    );
    const canonicalNames = new Set(
      getSessionToolDefs(ALL_VISIBILITY_FLAGS_ON).map((d) => d.name),
    );

    // Diff whitelist: deliberately EMPTY. At this boundary the Pi proxy is a
    // pure forward of the canonical filter plus the mcp__session__ prefix —
    // there are NO intended structural (non-flag-controlled) differences, so
    // the name sets must match exactly. Any delta is a dropped or renamed
    // flag forward (the POO-134 class of bug: allowGoalUpdate was omitted
    // from getSessionToolProxyDefs and goal_update silently vanished on Pi),
    // never an accepted asymmetry — do not add silent exceptions here.
    expect([...proxyNames].sort()).toEqual([...canonicalNames].sort());
  });
});

describe('POO-535: delegate joins BOTH channels under the same flag (UC-04)', () => {
  const WS = '/tmp/parity-delegate-ws';

  it('Pi channel: mcp__session__delegate is visible under the full-visibility matrix', () => {
    const proxyNames = getSessionToolProxyDefs(ALL_VISIBILITY_FLAGS_ON).map((d) => d.name);
    expect(proxyNames).toContain('mcp__session__delegate');
  });

  it('Claude channel: the adapter mounts the delegate tool when allowDelegate arms', () => {
    const armed = claudeRegisteredTools(
      getSessionScopedTools('parity-delegate-armed', WS, WS, undefined, undefined, { allowDelegate: true }),
    );
    expect(Object.keys(armed)).toContain('delegate');
  });

  it('Claude channel: fail-closed — no flag, no delegate tool', () => {
    const unarmed = claudeRegisteredTools(
      getSessionScopedTools('parity-delegate-unarmed', WS, WS, undefined, undefined, { allowDelegate: false }),
    );
    expect(Object.keys(unarmed)).not.toContain('delegate');
  });

  it('two channels see the SAME canonical name under the flag (one registry, two spellings)', () => {
    // The canonical registry owns the name once; Pi prefixes mcp__session__,
    // the Claude adapter registers the bare name (the SDK prefixes it at the
    // protocol level). The parity guard already forces both backend lists to
    // declare it — this pins the VISIBLE surfaces to the same flag.
    expect(getSessionToolDefs(ALL_VISIBILITY_FLAGS_ON).map((d) => d.name)).toContain('delegate');
    expect(SESSION_BACKEND_TOOL_NAMES.has('delegate')).toBe(true);
    expect(PI_BACKEND_SESSION_TOOL_NAMES.has('delegate')).toBe(true);
    expect(CLAUDE_BACKEND_SESSION_TOOL_NAMES.has('delegate')).toBe(true);
  });
});
