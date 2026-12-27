/**
 * POO-533 — 脑子工具白名单（FR-19、PM-06、PM-07、H9、M9）。
 */
import { describe, expect, it } from 'bun:test';
import {
  DELEGATE_EXPLICITLY_EXCLUDED_TOOLS,
  DELEGATE_TOOL_WHITELIST,
  capabilityBuiltinTools,
  delegateLogicalToolName,
  delegateProxyToolName,
  isDelegateToolAllowed,
  judgeDelegateToolRequest,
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

  it('复判按档位：edit/write 对 write/bash 档放行、对 read 档拒；bash 只对 bash 档放行', () => {
    // read（缺省）：写与命令一律不存在。
    expect(judgeDelegateToolRequest('edit', 'read').allowed).toBe(false);
    expect(judgeDelegateToolRequest('write', 'read').allowed).toBe(false);
    expect(judgeDelegateToolRequest('bash', 'read').allowed).toBe(false);
    expect(judgeDelegateToolRequest('bash').allowed).toBe(false); // 缺省 = read
    // write：写放行、命令仍拒。
    expect(judgeDelegateToolRequest('edit', 'write')).toEqual({ allowed: true, logicalName: 'edit' });
    expect(judgeDelegateToolRequest('write', 'write')).toEqual({ allowed: true, logicalName: 'write' });
    expect(judgeDelegateToolRequest('bash', 'write').allowed).toBe(false);
    // bash：写＋命令都放行。
    expect(judgeDelegateToolRequest('edit', 'bash').allowed).toBe(true);
    expect(judgeDelegateToolRequest('write', 'bash').allowed).toBe(true);
    expect(judgeDelegateToolRequest('bash', 'bash')).toEqual({ allowed: true, logicalName: 'bash' });
  });

  it('防嵌套与宿主工具的排除不随档位放开', () => {
    for (const capability of ['read', 'write', 'bash'] as const) {
      expect(judgeDelegateToolRequest('mcp__session__delegate', capability).allowed).toBe(false);
      expect(judgeDelegateToolRequest('use_tool', capability).allowed).toBe(false);
      expect(judgeDelegateToolRequest('spawn_session', capability).allowed).toBe(false);
      expect(judgeDelegateToolRequest('call_llm', capability).allowed).toBe(false);
    }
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
