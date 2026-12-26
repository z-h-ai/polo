/**
 * POO-533 — 脑子工具白名单（FR-19、PM-06、PM-07、H9、M9）。
 */
import { describe, expect, it } from 'bun:test';
import {
  DELEGATE_EXPLICITLY_EXCLUDED_TOOLS,
  DELEGATE_TOOL_WHITELIST,
  delegateLogicalToolName,
  delegateProxyToolName,
  isDelegateToolAllowed,
  judgeDelegateToolRequest,
} from '../delegate/toolset.ts';

describe('delegate 工具白名单', () => {
  it('只读工具在清单内', () => {
    for (const name of ['read', 'grep', 'find', 'ls', 'project_context_search', 'project_context_read', 'project_context_grep', 'project_context_read_lines', 'connector_feishu_search', 'connector_feishu_fetch', 'connector_folder_read', 'connector_dingtalk_search', 'connector_wecom_fetch']) {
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

  it('写工具与宿主工具不在清单内（PM-03：首版只读）', () => {
    for (const name of ['bash', 'edit', 'write', 'edit_file_at', 'browser_tool', 'polo_image_generate', 'polo_image_batch', 'polo_publish_airdrop', 'call_llm', 'render_ui', 'generate_app']) {
      expect(isDelegateToolAllowed(name)).toBe(false);
    }
  });

  it('白名单与显式排除名单无交集', () => {
    for (const name of DELEGATE_TOOL_WHITELIST) {
      expect(DELEGATE_EXPLICITLY_EXCLUDED_TOOLS.has(name)).toBe(false);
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
