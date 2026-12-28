import { describe, it, expect } from 'bun:test';
import {
  ASSISTANT_HOST_TOOL_NAMES,
  ASSISTANT_IMAGE_DEFAULT_MODEL,
  SESSION_TOOL_DEFS,
  getSessionToolDefs,
  getSessionToolNames,
  getSessionToolRegistry,
  getSessionBackendToolNames,
  getSessionSafeAllowedToolNames,
  getSessionSafeBlockedToolNames,
  getToolDefsAsJsonSchema,
} from './tool-defs.ts';

describe('session tool filtering helpers', () => {
  it('excludes developer feedback tool when includeDeveloperFeedback is false', () => {
    const defs = getSessionToolDefs({ includeDeveloperFeedback: false });
    const names = defs.map(d => d.name);

    expect(names.includes('send_developer_feedback')).toBe(false);
  });

  it('includes developer feedback tool when includeDeveloperFeedback is true', () => {
    const defs = getSessionToolDefs({ includeDeveloperFeedback: true });
    const names = defs.map(d => d.name);

    expect(names.includes('send_developer_feedback')).toBe(true);
  });

  it('name set and registry stay aligned for filtered output', () => {
    const names = getSessionToolNames({ includeDeveloperFeedback: false });
    const registry = getSessionToolRegistry({ includeDeveloperFeedback: false });

    expect(registry.has('send_developer_feedback')).toBe(false);
    expect(names.has('send_developer_feedback')).toBe(false);

    for (const name of names) {
      expect(registry.has(name)).toBe(true);
    }
  });

  it('json schema conversion respects includeDeveloperFeedback filter', () => {
    const defs = getToolDefsAsJsonSchema({ includeDeveloperFeedback: false });
    const names = defs.map(d => d.name);

    expect(names.includes('send_developer_feedback')).toBe(false);
  });

  it('all canonical session tools declare safeMode metadata', () => {
    for (const def of SESSION_TOOL_DEFS) {
      expect(def.safeMode === 'allow' || def.safeMode === 'block').toBe(true);
    }
  });

  it('safe-mode helper sets classify expected tools', () => {
    const allowed = getSessionSafeAllowedToolNames();
    const blocked = getSessionSafeBlockedToolNames();

    expect(allowed.has('send_developer_feedback')).toBe(true);
    expect(allowed.has('call_llm')).toBe(true);
    expect(allowed.has('browser_tool')).toBe(true);
    expect(allowed.has('script_sandbox')).toBe(true);
    // POO-565 U6 (D19): plan mode allows spawning children — the read-only
    // clamp moved to dispatch time, so spawn_session left the blocked set.
    expect(allowed.has('spawn_session')).toBe(true);

    expect(blocked.has('source_oauth_trigger')).toBe(true);
    expect(blocked.has('source_credential_prompt')).toBe(true);
    expect(blocked.has('spawn_session')).toBe(false);
  });

  it('safe-mode helpers support MCP prefixing', () => {
    const allowedPrefixed = getSessionSafeAllowedToolNames({ prefix: 'mcp__session__' });
    const blockedPrefixed = getSessionSafeBlockedToolNames({ prefix: 'mcp__session__' });

    expect(allowedPrefixed.has('mcp__session__send_developer_feedback')).toBe(true);
    expect(allowedPrefixed.has('mcp__session__call_llm')).toBe(true);
    expect(allowedPrefixed.has('mcp__session__script_sandbox')).toBe(true);
    expect(allowedPrefixed.has('mcp__session__spawn_session')).toBe(true);
    expect(blockedPrefixed.has('mcp__session__source_oauth_trigger')).toBe(true);
    expect(blockedPrefixed.has('mcp__session__spawn_session')).toBe(false);
  });
});

describe('render_ui tool gating', () => {
  it('does not register render_ui by default (fail closed)', () => {
    const names = getSessionToolNames();
    expect(names.has('render_ui')).toBe(false);
  });

  it('does not register render_ui when the toggle flag is off', () => {
    const defs = getSessionToolDefs({ allowRenderUi: false, allowRequestUserInput: true });
    const names = defs.map(d => d.name);

    expect(names.includes('render_ui')).toBe(false);
  });

  it('registers render_ui only when the toggle flag is on', () => {
    const defs = getSessionToolDefs({ allowRenderUi: true });
    const def = defs.find(d => d.name === 'render_ui');

    expect(def).toBeDefined();
    expect(def?.executionMode).toBe('registry');
    expect(def?.safeMode).toBe('allow');
    expect(def?.readOnly).toBe(true);
    expect(def?.handler).toBeDefined();
  });

  it('json schema conversion respects the allowRenderUi filter', () => {
    const off = getToolDefsAsJsonSchema({ prefix: 'mcp__session__' }).map(d => d.name);
    expect(off.includes('mcp__session__render_ui')).toBe(false);

    const on = getToolDefsAsJsonSchema({ prefix: 'mcp__session__', allowRenderUi: true }).map(d => d.name);
    expect(on.includes('mcp__session__render_ui')).toBe(true);
  });
});

describe('generate_app tool gating', () => {
  it('does not register generate_app by default (fail closed)', () => {
    const names = getSessionToolNames();
    expect(names.has('generate_app')).toBe(false);
  });

  it('does not register generate_app when the toggle flag is off', () => {
    const defs = getSessionToolDefs({ allowGenerateApp: false, allowRenderUi: true, allowRequestUserInput: true });
    const names = defs.map(d => d.name);

    expect(names.includes('generate_app')).toBe(false);
  });

  it('registers generate_app only when the toggle flag is on', () => {
    const defs = getSessionToolDefs({ allowGenerateApp: true });
    const def = defs.find(d => d.name === 'generate_app');

    expect(def).toBeDefined();
    expect(def?.executionMode).toBe('registry');
    expect(def?.safeMode).toBe('allow');
    expect(def?.handler).toBeDefined();
  });

  it('render_ui and generate_app toggle independently', () => {
    const onlyCanvas = getSessionToolDefs({ allowGenerateApp: true }).map(d => d.name);
    expect(onlyCanvas.includes('generate_app')).toBe(true);
    expect(onlyCanvas.includes('render_ui')).toBe(false);

    const onlyInline = getSessionToolDefs({ allowRenderUi: true }).map(d => d.name);
    expect(onlyInline.includes('render_ui')).toBe(true);
    expect(onlyInline.includes('generate_app')).toBe(false);
  });

  it('json schema conversion respects the allowGenerateApp filter', () => {
    const off = getToolDefsAsJsonSchema({ prefix: 'mcp__session__' }).map(d => d.name);
    expect(off.includes('mcp__session__generate_app')).toBe(false);

    const on = getToolDefsAsJsonSchema({ prefix: 'mcp__session__', allowGenerateApp: true }).map(d => d.name);
    expect(on.includes('mcp__session__generate_app')).toBe(true);
  });
});

describe('update_app_data tool gating (P1-3 — shares the generate_app gate)', () => {
  it('does not register update_app_data by default (fail closed)', () => {
    const names = getSessionToolNames();
    expect(names.has('update_app_data')).toBe(false);
  });

  it('does not register update_app_data when the canvas toggle flag is off', () => {
    const defs = getSessionToolDefs({ allowGenerateApp: false, allowRenderUi: true, allowRequestUserInput: true });
    expect(defs.map(d => d.name).includes('update_app_data')).toBe(false);
  });

  it('registers update_app_data only when the canvas toggle flag is on', () => {
    const def = getSessionToolDefs({ allowGenerateApp: true }).find(d => d.name === 'update_app_data');

    expect(def).toBeDefined();
    expect(def?.executionMode).toBe('registry');
    expect(def?.safeMode).toBe('allow');
    expect(def?.handler).toBeDefined();
  });

  it('update_app_data and generate_app are always visible together (or not at all)', () => {
    for (const allowGenerateApp of [false, true]) {
      const names = getSessionToolDefs({ allowGenerateApp }).map(d => d.name);
      expect(names.includes('generate_app')).toBe(allowGenerateApp);
      expect(names.includes('update_app_data')).toBe(allowGenerateApp);
    }
  });

  it('json schema conversion respects the shared gate', () => {
    const off = getToolDefsAsJsonSchema({ prefix: 'mcp__session__' }).map(d => d.name);
    expect(off.includes('mcp__session__update_app_data')).toBe(false);

    const on = getToolDefsAsJsonSchema({ prefix: 'mcp__session__', allowGenerateApp: true }).map(d => d.name);
    expect(on.includes('mcp__session__update_app_data')).toBe(true);
  });

  it('generate_app description carries the data-iteration contract (P1-3 model-side)', () => {
    const def = SESSION_TOOL_DEFS.find(d => d.name === 'generate_app');
    expect(def?.description).toContain('polo-app-data');
    expect(def?.description).toContain('update_app_data');
    expect(def?.description).toContain('reserve updateOf for structural changes');
    expect(def?.description).toContain('polo-create-app');
  });

  it('generate_app html field pins the poloai:// link rule: ui-event is the only allowed link (POO-342)', () => {
    const def = SESSION_TOOL_DEFS.find(d => d.name === 'generate_app');
    expect(def?.inputSchema.shape.html?.description).toContain('no poloai:// links except ui-event.');
  });
});

describe('POO-286 main-assistant host tools gating (allowHostTools)', () => {
  const HOST_TOOL_NAMES = ['polo_image_generate', 'polo_image_batch', 'polo_publish_airdrop'];

  it('does not register any host tool by default (fail closed)', () => {
    const names = getSessionToolNames();
    for (const name of HOST_TOOL_NAMES) {
      expect(names.has(name)).toBe(false);
    }
  });

  it('does not register host tools when the flag is explicitly off', () => {
    const defs = getSessionToolDefs({ allowHostTools: false, allowRenderUi: true, allowRequestUserInput: true });
    const names = defs.map(d => d.name);
    for (const name of HOST_TOOL_NAMES) {
      expect(names.includes(name)).toBe(false);
    }
  });

  it('ASSISTANT_HOST_TOOL_NAMES lists exactly the three host tools and matches the registry', () => {
    const listedNames: string[] = [...ASSISTANT_HOST_TOOL_NAMES];
    expect(listedNames).toEqual(HOST_TOOL_NAMES);
    for (const name of ASSISTANT_HOST_TOOL_NAMES) {
      expect(SESSION_TOOL_DEFS.find(d => d.name === name)?.executionMode).toBe('backend');
    }
  });

  it('registers all three host tools only when allowHostTools is on, as backend tools', () => {
    const defs = getSessionToolDefs({ allowHostTools: true });
    for (const name of ASSISTANT_HOST_TOOL_NAMES) {
      const def = defs.find(d => d.name === name);
      expect(def).toBeDefined();
      expect(def?.executionMode).toBe('backend');
      expect(def?.safeMode).toBe('allow');
      expect(def?.handler).toBeNull();
      expect(def?.readOnly).toBe(false);
    }
  });

  it('allowHostTools toggles independently from the other desktop gates', () => {
    const onlyHost = getSessionToolDefs({ allowHostTools: true }).map(d => d.name);
    expect(onlyHost.includes('polo_image_generate')).toBe(true);
    expect(onlyHost.includes('render_ui')).toBe(false);
    expect(onlyHost.includes('generate_app')).toBe(false);

    const onlyGenui = getSessionToolDefs({ allowRenderUi: true, allowGenerateApp: true }).map(d => d.name);
    expect(onlyGenui.includes('polo_image_generate')).toBe(false);
    expect(onlyGenui.includes('render_ui')).toBe(true);
    expect(onlyGenui.includes('generate_app')).toBe(true);
  });

  it('backend tool name set follows the same gate', () => {
    const defaultBackend = getSessionBackendToolNames();
    for (const name of ASSISTANT_HOST_TOOL_NAMES) {
      expect(defaultBackend.has(name)).toBe(false);
    }
    const hostBackend = getSessionBackendToolNames({ allowHostTools: true });
    for (const name of ASSISTANT_HOST_TOOL_NAMES) {
      expect(hostBackend.has(name)).toBe(true);
    }
  });

  it('registry view stays aligned with the filtered defs', () => {
    const registry = getSessionToolRegistry({ allowHostTools: true });
    for (const name of ASSISTANT_HOST_TOOL_NAMES) {
      expect(registry.has(name)).toBe(true);
    }
    const closedRegistry = getSessionToolRegistry();
    for (const name of ASSISTANT_HOST_TOOL_NAMES) {
      expect(closedRegistry.has(name)).toBe(false);
    }
  });

  it('json schema conversion respects the allowHostTools filter', () => {
    const off = getToolDefsAsJsonSchema({ prefix: 'mcp__session__' }).map(d => d.name);
    for (const name of ASSISTANT_HOST_TOOL_NAMES) {
      expect(off.includes(`mcp__session__${name}`)).toBe(false);
    }
    const on = getToolDefsAsJsonSchema({ prefix: 'mcp__session__', allowHostTools: true }).map(d => d.name);
    for (const name of ASSISTANT_HOST_TOOL_NAMES) {
      expect(on.includes(`mcp__session__${name}`)).toBe(true);
    }
  });

  it('host tool descriptions carry the model-side contract (paths, no retry, confirmation, honesty)', () => {
    const defs = new Map(getSessionToolDefs({ allowHostTools: true }).map(d => [d.name, d]));
    const imageGenerate = defs.get('polo_image_generate');
    expect(imageGenerate?.description).toContain('session working directory');
    expect(imageGenerate?.description).toContain('8 path segments');
    expect(imageGenerate?.description).toContain('NEVER retried automatically');
    expect(imageGenerate?.description).toContain('honestly');

    const batch = defs.get('polo_image_batch');
    expect(batch?.description).toContain('per-item fault isolation');
    expect(batch?.description).toContain('NEVER retried automatically');

    const publish = defs.get('polo_publish_airdrop');
    expect(publish?.description).toContain('asks the user for confirmation');
    expect(publish?.description).toContain('WITHOUT asking again');
    expect(publish?.description).toContain('NEVER retried automatically');
    expect(publish?.description).toContain('honestly');
  });

  it('ASSISTANT_IMAGE_DEFAULT_MODEL is a non-empty model id used in the image schema descriptions', () => {
    expect(typeof ASSISTANT_IMAGE_DEFAULT_MODEL).toBe('string');
    expect(ASSISTANT_IMAGE_DEFAULT_MODEL.length).toBeGreaterThan(0);
    const def = SESSION_TOOL_DEFS.find(d => d.name === 'polo_image_generate');
    expect(def?.description.length).toBeGreaterThan(0);
  });
});

describe('POO-286 host tool schema shapes (mirror of the app-side host proxy tools)', () => {
  it('polo_image_generate requires prompt and constrains size/n/referenceImagePaths/outputDir', () => {
    const def = SESSION_TOOL_DEFS.find(d => d.name === 'polo_image_generate');
    expect(def).toBeDefined();
    const schema = def?.inputSchema;
    expect(() => schema!.parse({})).toThrow();
    expect(() => schema!.parse({ prompt: 'a cat', size: '1024x1024', n: 2, referenceImagePaths: ['assets/ref.png'], outputDir: 'assets' })).not.toThrow();
    expect(() => schema!.parse({ prompt: 'a cat', size: '1024X1024' })).toThrow(); // regex must be lowercase x
    expect(() => schema!.parse({ prompt: 'a cat', size: 'big' })).toThrow();
    expect(() => schema!.parse({ prompt: 'a cat', n: 0 })).toThrow();
    expect(() => schema!.parse({ prompt: 'a cat', n: 5 })).toThrow();
    expect(() => schema!.parse({ prompt: 'a cat', n: 2.5 })).toThrow();
    expect(() => schema!.parse({ prompt: 'a cat', referenceImagePaths: ['1', '2', '3', '4', '5'] })).toThrow();
    expect(() => schema!.parse({ prompt: 'a cat', unexpected: true })).toThrow();
  });

  it('polo_image_batch requires 1..20 items and accepts a default model', () => {
    const def = SESSION_TOOL_DEFS.find(d => d.name === 'polo_image_batch');
    expect(def).toBeDefined();
    const schema = def?.inputSchema;
    expect(() => schema!.parse({})).toThrow();
    expect(() => schema!.parse({ items: [] })).toThrow();
    const items = Array.from({ length: 20 }, (_, i) => ({ prompt: `item-${i}` }));
    expect(() => schema!.parse({ items, model: 'm' })).not.toThrow();
    expect(() => schema!.parse({ items: [...items, { prompt: 'item-21' }] })).toThrow();
    expect(() => schema!.parse({ items: [{ prompt: 'x', size: 'nope' }] })).toThrow();
  });

  it('polo_publish_airdrop requires name (1..200) and constrains the optional fields', () => {
    const def = SESSION_TOOL_DEFS.find(d => d.name === 'polo_publish_airdrop');
    expect(def).toBeDefined();
    const schema = def?.inputSchema;
    expect(() => schema!.parse({})).toThrow();
    expect(() => schema!.parse({ name: 'demo', projectDir: 'dist', projectId: 'abc', verifyUrl: true, includeDirs: ['design'] })).not.toThrow();
    expect(() => schema!.parse({ name: '' })).toThrow();
    expect(() => schema!.parse({ name: 'x'.repeat(201) })).toThrow();
    expect(() => schema!.parse({ name: 'demo', verifyUrl: 'yes' })).toThrow();
    expect(() => schema!.parse({ name: 'demo', includeDirs: 'design' })).toThrow();
  });
});

describe('delegate visibility (POO-533, fail-closed)', () => {
  it('allowDelegate defaults to false — the delegate tool never registers', () => {
    const names = getSessionToolDefs({}).map(d => d.name);
    expect(names).not.toContain('delegate');
    expect(getSessionToolNames({}).has('delegate')).toBe(false);
    const jsonSchemaNames = getToolDefsAsJsonSchema({ prefix: 'mcp__session__' }).map(d => d.name);
    expect(jsonSchemaNames).not.toContain('mcp__session__delegate');
  });

  it('allowDelegate: true exposes the delegate tool (backend, safe-allow, read-only)', () => {
    const defs = getSessionToolDefs({ allowDelegate: true });
    const def = defs.find(d => d.name === 'delegate');
    expect(def).toBeDefined();
    expect(def!.executionMode).toBe('backend');
    expect(def!.safeMode).toBe('allow');
    expect(def!.readOnly).toBe(true);
    expect(def!.handler).toBeNull();
    const proxyNames = getToolDefsAsJsonSchema({ prefix: 'mcp__session__', allowDelegate: true }).map(d => d.name);
    expect(proxyNames).toContain('mcp__session__delegate');
  });

  it('delegate is a backend tool in the canonical registry (parity lists must declare it)', () => {
    expect(getSessionBackendToolNames({ allowDelegate: true }).has('delegate')).toBe(true);
  });
});
