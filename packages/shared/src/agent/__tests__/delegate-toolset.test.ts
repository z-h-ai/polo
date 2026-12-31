/**
 * POO-533 — 脑子工具白名单（FR-19、PM-06、PM-07、H9、M9）。
 * POO-608 — 七种内建工具名单（SUB_AGENT_TOOL_NAMES/BrainToolKind）、
 * builtinToolKinds 归一；judge 第二参改收允许的内建名集合（档位展开成
 * 集合传入，放行/拒语义与旧档位判定一致）。
 */
import { describe, expect, it } from 'bun:test';
import {
  DELEGATE_EXPLICITLY_EXCLUDED_TOOLS,
  DELEGATE_TOOL_WHITELIST,
  capabilityBuiltinTools,
  builtinToolKinds,
  delegateLogicalToolName,
  delegateProxyToolName,
  isDelegateToolAllowed,
  judgeDelegateToolRequest,
  SUB_AGENT_TOOL_NAMES,
} from '../delegate/toolset.ts';

describe('delegate 工具白名单', () => {
  it('只读工具在清单内', () => {
    for (const name of ['read', 'grep', 'find', 'ls', 'project_context_search', 'project_context_read', 'project_context_grep', 'project_context_read_lines', 'connector_feishu_search', 'connector_feishu_fetch', 'connector_dingtalk_search', 'connector_wecom_fetch']) {
      expect(isDelegateToolAllowed(name)).toBe(true);
    }
  });

  it('换脑工具本身不在清单内（PM-06：无法嵌套）', () => {
    expect(isDelegateToolAllowed('delegate')).toBe(false);
    expect(isDelegateToolAllowed('mcp__session__delegate')).toBe(false);
    expect(DELEGATE_EXPLICITLY_EXCLUDED_TOOLS.has('delegate')).toBe(true);
    expect(DELEGATE_EXPLICITLY_EXCLUDED_TOOLS.has('mcp__session__delegate')).toBe(true);
  });

  it('use_tool / load_tools 显式排除（M9）', () => {
    expect(DELEGATE_EXPLICITLY_EXCLUDED_TOOLS.has('use_tool')).toBe(true);
    expect(DELEGATE_EXPLICITLY_EXCLUDED_TOOLS.has('load_tools')).toBe(true);
    expect(DELEGATE_EXPLICITLY_EXCLUDED_TOOLS.has('mcp__session__use_tool')).toBe(true);
    expect(DELEGATE_EXPLICITLY_EXCLUDED_TOOLS.has('mcp__session__load_tools')).toBe(true);
    expect(isDelegateToolAllowed('use_tool')).toBe(false);
    expect(isDelegateToolAllowed('load_tools')).toBe(false);
  });

  it('建会话、自动化、订阅、提问不在清单内（FR-19、PM-07）', () => {
    for (const name of ['spawn_session', 'send_agent_message', 'subscribe_task', 'unsubscribe_task', 'list_task_subscriptions', 'emit_task_event', 'automations_create', 'automations_update', 'automations_set_enabled', 'request_user_input']) {
      expect(isDelegateToolAllowed(name)).toBe(false);
    }
  });

  it('写工具不在只读基线清单内；宿主工具任何档位都不在（PM-03 基线）', () => {
    for (const name of ['bash', 'edit', 'write', 'edit_file_at', 'browser_tool', 'polo_image_generate', 'polo_image_batch', 'polo_publish_airdrop', 'call_llm', 'render_ui', 'generate_app']) {
      expect(isDelegateToolAllowed(name)).toBe(false);
    }
  });

  it('白名单与显式排除名单无交集', () => {
    for (const name of DELEGATE_TOOL_WHITELIST) {
      expect(DELEGATE_EXPLICITLY_EXCLUDED_TOOLS.has(name)).toBe(false);
    }
    // POO-553 第二裁定：bash/edit/write 改随档位，不再在显式排除名单里
    // 一刀切（防嵌套/宿主工具/网络面的排除保持不变）。
    expect(DELEGATE_EXPLICITLY_EXCLUDED_TOOLS.has('bash')).toBe(false);
    expect(DELEGATE_EXPLICITLY_EXCLUDED_TOOLS.has('edit')).toBe(false);
    expect(DELEGATE_EXPLICITLY_EXCLUDED_TOOLS.has('write')).toBe(false);
    expect(DELEGATE_EXPLICITLY_EXCLUDED_TOOLS.has('use_tool')).toBe(true);
    expect(DELEGATE_EXPLICITLY_EXCLUDED_TOOLS.has('spawn_session')).toBe(true);
  });
});

describe('POO-553 第二裁定 — 档位内建工具集与复判（capability）', () => {
  it('capabilityBuiltinTools：read 只读；write 加 edit/write；bash 再加 bash', () => {
    expect(capabilityBuiltinTools('read')).toEqual(['read', 'grep', 'find', 'ls']);
    expect(capabilityBuiltinTools('write')).toEqual(['read', 'grep', 'find', 'ls', 'edit', 'write']);
    expect(capabilityBuiltinTools('bash')).toEqual(['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash']);
  });

  it('POO-608：judge 第二参 = 允许的内建名集合——档位展开成集合传入，语义与旧档位判定一致', () => {
    // read（缺省集合 = 只读四件）：写与命令一律不存在。
    const readSet = capabilityBuiltinTools('read');
    expect(judgeDelegateToolRequest('edit', readSet).allowed).toBe(false);
    expect(judgeDelegateToolRequest('write', readSet).allowed).toBe(false);
    expect(judgeDelegateToolRequest('bash', readSet).allowed).toBe(false);
    expect(judgeDelegateToolRequest('bash').allowed).toBe(false); // 缺省 = 只读四件
    expect(judgeDelegateToolRequest('read', readSet)).toEqual({ allowed: true, logicalName: 'read' });
    // write：写放行、命令仍拒。
    const writeSet = capabilityBuiltinTools('write');
    expect(judgeDelegateToolRequest('edit', writeSet)).toEqual({ allowed: true, logicalName: 'edit' });
    expect(judgeDelegateToolRequest('write', writeSet)).toEqual({ allowed: true, logicalName: 'write' });
    expect(judgeDelegateToolRequest('bash', writeSet).allowed).toBe(false);
    // bash：写＋命令都放行。
    const bashSet = capabilityBuiltinTools('bash');
    expect(judgeDelegateToolRequest('edit', bashSet).allowed).toBe(true);
    expect(judgeDelegateToolRequest('write', bashSet).allowed).toBe(true);
    expect(judgeDelegateToolRequest('bash', bashSet)).toEqual({ allowed: true, logicalName: 'bash' });
    // 退化清单：空集合拒绝一切裸名（连 read 都不在）。
    expect(judgeDelegateToolRequest('read', []).allowed).toBe(false);
    // 任意子集清单驱动：只给 [read, bash] 时 grep 拒。
    expect(judgeDelegateToolRequest('grep', ['read', 'bash']).allowed).toBe(false);
    expect(judgeDelegateToolRequest('bash', ['read', 'bash']).allowed).toBe(true);
  });

  it('防嵌套与宿主工具的排除不随档位放开', () => {
    for (const capability of ['read', 'write', 'bash'] as const) {
      const allowed = capabilityBuiltinTools(capability);
      expect(judgeDelegateToolRequest('mcp__session__delegate', allowed).allowed).toBe(false);
      expect(judgeDelegateToolRequest('use_tool', allowed).allowed).toBe(false);
      expect(judgeDelegateToolRequest('spawn_session', allowed).allowed).toBe(false);
      expect(judgeDelegateToolRequest('call_llm', allowed).allowed).toBe(false);
    }
  });
});

describe('POO-608 — 七种内建工具名单与 builtinToolKinds', () => {
  it('SUB_AGENT_TOOL_NAMES：由三个既有数组按规范序拼出（读/写/命令三族，族内既有顺序）', () => {
    expect(SUB_AGENT_TOOL_NAMES).toEqual(['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash']);
    // 与档位全集一致：bash 档展开 = 名单本身。
    expect(capabilityBuiltinTools('bash')).toEqual(SUB_AGENT_TOOL_NAMES);
  });

  it('builtinToolKinds：缺省按 capabilityBuiltinTools 展开；与三档集合一致', () => {
    expect(builtinToolKinds({ capability: 'read' })).toEqual(['read', 'grep', 'find', 'ls']);
    expect(builtinToolKinds({ capability: 'write' })).toEqual(['read', 'grep', 'find', 'ls', 'edit', 'write']);
    expect(builtinToolKinds({ capability: 'bash' })).toEqual(['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash']);
  });

  it('builtinToolKinds：显式 tools 归一——按规范序排列、去重、未知名剔除（fail-closed）', () => {
    expect(builtinToolKinds({ capability: 'read', tools: ['bash', 'read', 'bash', 'not_a_tool'] }))
      .toEqual(['read', 'bash']);
    // tools 缺成员时只装列出的（清单驱动，不回落档位全集）。
    expect(builtinToolKinds({ capability: 'bash', tools: ['grep'] })).toEqual(['grep']);
    expect(builtinToolKinds({ capability: 'bash', tools: [] })).toEqual([]);
    // 全部七件（乱序输入）与 all 等价。
    expect(builtinToolKinds({ capability: 'read', tools: [...SUB_AGENT_TOOL_NAMES].reverse() }))
      .toEqual([...SUB_AGENT_TOOL_NAMES]);
  });
});

describe('H9 — 代理工具命名不与主会话登记名重合', () => {
  it('数据源代理工具带 delegate_proxy_ 前缀，主会话登记名都是 mcp__ 前缀或裸内建名，结构上不重合', () => {
    expect(delegateProxyToolName('project_context_search')).toBe('delegate_proxy_project_context_search');
    const proxyName = delegateProxyToolName('connector_feishu_fetch');
    expect(proxyName.startsWith('mcp__')).toBe(false);
    expect(delegateLogicalToolName(proxyName)).toBe('connector_feishu_fetch');
  });

  it('主进程复判放行白名单内、拒绝清单外', () => {
    expect(judgeDelegateToolRequest('read')).toEqual({ allowed: true, logicalName: 'read' });
    expect(judgeDelegateToolRequest(delegateProxyToolName('project_context_read'))).toEqual({ allowed: true, logicalName: 'project_context_read' });
    const denied = judgeDelegateToolRequest(delegateProxyToolName('bash'));
    expect(denied.allowed).toBe(false);
    const delegate = judgeDelegateToolRequest('mcp__session__delegate');
    expect(delegate.allowed).toBe(false);
    const useTool = judgeDelegateToolRequest('use_tool');
    expect(useTool.allowed).toBe(false);
    const unknown = judgeDelegateToolRequest('totally_unknown');
    expect(unknown.allowed).toBe(false);
  });

  it('复判拒绝一切 mcp__session__ 拼装形式（脑子拿不到会话域登记名）', () => {
    for (const name of ['mcp__session__get_session_info', 'mcp__session__list_sessions', 'mcp__session__project_context_search']) {
      expect(judgeDelegateToolRequest(name).allowed).toBe(false);
    }
  });
});
