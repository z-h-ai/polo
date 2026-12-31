/**
 * Update User Preferences Handler
 *
 * Updates stored user preferences (name, timezone, location, language, notes).
 * Uses an injected updatePreferences callback to avoid depending on @polo-ai/shared.
 *
 * POO-260 U-C6 (D11): the tool KEEPS its name and account fields (向后兼容红
 * 线) and gains optional `remember` / `forget` arrays routed through the
 * per-call personal-memory channel facade:
 * - `remember[]`: scope 'about_me'（缺省）→ 全局层；'project' 且会话绑定项目
 *   → 项目层私有；未绑定项目却声明 project → 校验错误、不写；`share:true` →
 *   不写记忆，转发既有 project_context_suggest 的「提议—用户确认」流程（无
 *   项目工具资格时回退项目层私有并在结果中说明）。
 * - `forget[]`: 服务端回收站＋抑制；无匹配也写抑制。
 * - `notes`: 记忆通道生效时忽略并在结果里指引改用 remember；**未登录窗口
 *   （facade 缺失）保持原行为**（MEM-41）——下方 legacy 路径与记忆化之前的
 *   实现逐字一致（含单次合并写）。
 */

import type { SessionToolContext } from '../context.ts';
import type {
  MemoryRememberItem,
  MemoryRememberItemResult,
  PersonalMemoryChannelFacade,
} from '../memory-types.ts';
import type { ToolResult } from '../types.ts';
import { successResponse, errorResponse } from '../response.ts';

export interface RememberItemArgs {
  text: string;
  scope?: 'about_me' | 'project';
  /** 裁决②：可选类目声明（缺省 facade 推断）。 */
  category?: 'preference' | 'ongoing' | 'lesson' | 'background';
  share?: boolean;
}

export interface UpdatePreferencesArgs {
  name?: string;
  timezone?: string;
  city?: string;
  region?: string;
  country?: string;
  language?: string;
  notes?: string;
  includeCoAuthoredBy?: boolean;
  remember?: RememberItemArgs[];
  forget?: string[];
}

/** 渲染层按 marker 解析的沉淀建议信封（同 project_context_suggest 的信封）。 */
const PC_DISTILL_SUGGESTIONS_V1 = 'PC_DISTILL_SUGGESTIONS_V1';

const MEMORY_CHANNEL_UNAVAILABLE = '个人记忆通道当前不可用（未登录或功能未启用）。';

/**
 * Handle the update_user_preferences tool call.
 *
 * Memory channel EFFECTIVE → new routing (remember/forget via facade, notes
 * frozen with guidance). Channel absent/ineffective → the EXACT legacy
 * behavior below (single merged updatePreferences call), plus an explicit
 * rejection when remember/forget were requested (never silently dropped,
 * never fabricated as saved).
 */
export async function handleUpdatePreferences(
  ctx: SessionToolContext,
  args: UpdatePreferencesArgs
): Promise<ToolResult> {
  const memoryChannel: PersonalMemoryChannelFacade | null | undefined = ctx.getPersonalMemoryChannel?.();
  const memoryActive = typeof memoryChannel?.remember === 'function';

  const rememberItems: MemoryRememberItem[] = Array.isArray(args.remember)
    ? args.remember
      .filter(item => item && typeof item.text === 'string' && item.text.trim().length > 0)
      .map(item => ({
        text: item.text,
        ...(item.scope === 'project' ? { scope: 'project' as const } : {}),
        // 裁决②：可选类目声明透传（缺省由 facade 推断）。
        ...(item.category !== undefined ? { category: item.category } : {}),
        ...(item.share === true ? { share: true } : {}),
      }))
    : [];
  const forgetTexts = Array.isArray(args.forget)
    ? args.forget.filter(text => typeof text === 'string' && text.trim().length > 0)
    : [];

  // ── 未登录窗口：逐字保留记忆化之前的原行为（MEM-41）──────────────────
  if (!memoryActive) {
    if (rememberItems.length > 0 || forgetTexts.length > 0) {
      return errorResponse(`${MEMORY_CHANNEL_UNAVAILABLE}本次 remember/forget 未写入；账号字段（name/timezone 等）如需更新请单独调用。`);
    }
    return handleLegacyPreferences(ctx, args);
  }

  // ── 记忆通道生效：新路由 ─────────────────────────────────────────────
  try {
    const sections: string[] = [];

    // 账号字段（name/timezone/language/location/includeCoAuthoredBy）保持
    // 原持久化路径不变（向后兼容红线）。
    const { updates, fields } = collectAccountFieldUpdates(args);
    if (fields.length > 0 && ctx.updatePreferences) {
      ctx.updatePreferences(updates);
      sections.push(`Updated user preferences: ${fields.join(', ')}`);
    }

    // notes 冻结语义（D11/MEM-41）：记忆通道生效时忽略并指引改用 remember。
    if (typeof args.notes === 'string' && args.notes.length > 0) {
      sections.push('备注（notes）已由个人记忆通道接管：本次未写入 notes；请改用 remember 数组保存要记住的内容（例：remember:[{"text":"…"}]）。');
    }

    // remember 分层路由（模型声明意图、服务端校验为第二道门）。
    if (rememberItems.length > 0) {
      const outcome = await memoryChannel!.remember(rememberItems);
      // share:true 转发：进入确认流程的条目组装成沉淀建议信封（渲染解析器
      // 容忍信封前的前缀文本）。无项目工具资格 → 回退项目层私有写入并在
      // 结果中说明（D11）。
      const sharedItems = outcome.items.filter(item => item.outcome === 'shared_proposed');
      if (sharedItems.length > 0) {
        const envelope = await forwardSharedSuggestions(ctx, sharedItems);
        if (envelope) {
          return successResponse(`${sections.join('\n')}\n${renderRememberOutcome(outcome)}\n${envelope}`);
        }
        const fallback = await memoryChannel!.remember(sharedItems.map(item => ({ text: item.text, scope: 'project' as const })));
        sections.push(renderRememberOutcome({
          ok: true,
          items: outcome.items.map(item => {
            if (item.outcome !== 'shared_proposed') return item;
            const fallbackItem = fallback.items.shift();
            if (!fallbackItem || fallbackItem.outcome !== 'saved') {
              return { text: item.text, outcome: 'error' as const, detail: '回退项目层私有写入失败' };
            }
            // 回退说明（D11）：无资格 → 项目层私有写入并在结果中言明。
            return { text: item.text, outcome: 'shared_fallback_private' as const };
          }),
          sharedCount: 0,
        }));
      } else {
        sections.push(renderRememberOutcome(outcome));
      }
    }

    // forget（服务端回收站＋抑制；无匹配也写抑制，防未来沉淀）。
    if (forgetTexts.length > 0) {
      const outcome = await memoryChannel!.forget(forgetTexts);
      sections.push(renderForgetOutcome(outcome));
    }

    if (sections.length === 0) {
      return successResponse('No preferences were updated (no valid fields provided)');
    }
    return successResponse(sections.join('\n'));
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return errorResponse(`Failed to update preferences: ${message}`);
  }
}

/**
 * LEGACY path — byte-for-byte the pre-memory behavior (single merged
 * updatePreferences write, notes replaces, same fields summary). Do not
 * "improve" this path: the not-signed-in window must keep its old behavior.
 */
async function handleLegacyPreferences(ctx: SessionToolContext, args: UpdatePreferencesArgs): Promise<ToolResult> {
  if (!ctx.updatePreferences) {
    return errorResponse('Preferences update is not available in this environment.');
  }

  try {
    const updates: Record<string, unknown> = {};

    if (args.name && typeof args.name === 'string') {
      updates.name = args.name;
    }
    if (args.timezone && typeof args.timezone === 'string') {
      updates.timezone = args.timezone;
    }
    if (args.language && typeof args.language === 'string') {
      updates.language = args.language;
    }

    // Handle location fields
    if (args.city || args.region || args.country) {
      const location: Record<string, string> = {};
      if (args.city && typeof args.city === 'string') {
        location.city = args.city;
      }
      if (args.region && typeof args.region === 'string') {
        location.region = args.region;
      }
      if (args.country && typeof args.country === 'string') {
        location.country = args.country;
      }
      updates.location = location;
    }

    // Handle notes (replace)
    if (args.notes && typeof args.notes === 'string') {
      updates.notes = args.notes;
    }

    // Handle co-author preference (explicit boolean)
    if (typeof args.includeCoAuthoredBy === 'boolean') {
      updates.includeCoAuthoredBy = args.includeCoAuthoredBy;
    }

    // Check if anything was actually updated
    const fields = Object.keys(updates).filter(k => k !== 'location');
    if (updates.location) {
      fields.push(...Object.keys(updates.location as Record<string, string>).map(k => `location.${k}`));
    }

    if (fields.length === 0) {
      return successResponse('No preferences were updated (no valid fields provided)');
    }

    ctx.updatePreferences(updates);
    return successResponse(`Updated user preferences: ${fields.join(', ')}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return errorResponse(`Failed to update preferences: ${message}`);
  }
}

/** 账号字段收集（原 legacy 字段逻辑的收集形态；location 展开成子字段名）。 */
function collectAccountFieldUpdates(args: UpdatePreferencesArgs): { updates: Record<string, unknown>; fields: string[] } {
  const updates: Record<string, unknown> = {};
  if (args.name && typeof args.name === 'string') updates.name = args.name;
  if (args.timezone && typeof args.timezone === 'string') updates.timezone = args.timezone;
  if (args.language && typeof args.language === 'string') updates.language = args.language;
  if (args.city || args.region || args.country) {
    const location: Record<string, string> = {};
    if (args.city && typeof args.city === 'string') location.city = args.city;
    if (args.region && typeof args.region === 'string') location.region = args.region;
    if (args.country && typeof args.country === 'string') location.country = args.country;
    updates.location = location;
  }
  if (typeof args.includeCoAuthoredBy === 'boolean') updates.includeCoAuthoredBy = args.includeCoAuthoredBy;
  const fields = Object.keys(updates).filter(k => k !== 'location');
  if (updates.location) {
    fields.push(...Object.keys(updates.location as Record<string, string>).map(k => `location.${k}`));
  }
  return { updates, fields };
}

/** remember 结果的模型可读摘要（含未绑定项目声明 project 的校验错误）。 */
function renderRememberOutcome(outcome: import('../memory-types.ts').MemoryRememberOutcome): string {
  if (!outcome.ok) {
    return `记忆写入失败：${outcome.error ?? '未知错误'}。请如实告知用户本次未能保存记忆，不要假设已保存。`;
  }
  const lines: string[] = [];
  for (const item of outcome.items) {
    switch (item.outcome) {
      case 'saved':
        lines.push(`已记住：${truncateForLog(item.text)}`);
        break;
      case 'unchanged':
        lines.push(`内容与已有记忆相同，未重复新建：${truncateForLog(item.text)}`);
        break;
      case 'shared_proposed':
        lines.push(`已转入项目共享事实的确认流程（等用户勾选确认，未直接写入）：${truncateForLog(item.text)}`);
        break;
      case 'shared_fallback_private':
        lines.push(`当前会话没有项目共享事实的写入资格，已改为项目层私有记忆：${truncateForLog(item.text)}`);
        break;
      default:
        lines.push(`未写入：${truncateForLog(item.text)}${item.detail ? `（${item.detail}）` : ''}`);
    }
  }
  return lines.join('\n');
}

/** forget 结果的模型可读摘要。 */
function renderForgetOutcome(outcome: import('../memory-types.ts').MemoryForgetOutcome): string {
  if (!outcome.ok) {
    return `忘掉失败：${outcome.error ?? '未知错误'}。请如实告知用户本次未能忘掉，不要假设已删除。`;
  }
  const parts: string[] = [];
  if (outcome.matchedCount > 0) parts.push(`已忘掉 ${outcome.matchedCount} 条匹配记忆（移入回收站并登记抑制）`);
  if (outcome.suppressedWithoutMatch > 0) parts.push(`${outcome.suppressedWithoutMatch} 条无匹配，已登记抑制（以后不会再被沉淀）`);
  // 顺带④：预校验剔除的条数与原文如实说明（不拖垮整批；模型看得见哪条
  // 没提交、为什么）。
  if ((outcome.dropped ?? 0) > 0) {
    const droppedItems = (outcome.droppedTexts ?? []).map(text => `「${truncateForLog(text)}」`).join('、');
    parts.push(`${outcome.dropped} 条未提交（每条需归一化后 ≥4 字符且 ≤500 字符）${droppedItems ? `：${droppedItems}` : ''}`);
  }
  if (parts.length === 0) {
    parts.push(outcome.error ?? '已完成忘掉流程');
  }
  return parts.join('；') + '。';
}

/** share:true 转发：调用项目沉淀建议门并组装信封；无资格返回 null。 */
async function forwardSharedSuggestions(
  ctx: SessionToolContext,
  sharedItems: MemoryRememberItemResult[],
): Promise<string | null> {
  const facade = ctx.getProjectContext?.();
  if (!facade || typeof facade.suggest !== 'function') return null;
  try {
    const gate = await facade.suggest();
    if (!gate.ok) return null;
  } catch {
    return null;
  }
  const envelope = {
    marker: PC_DISTILL_SUGGESTIONS_V1,
    accepted: sharedItems.length,
    message: `用户要求把 ${sharedItems.length} 条内容共享进团队项目事实：已展示确认清单，等用户勾选确认；未确认前没有写入任何内容。`,
    suggestions: sharedItems.map((item, index) => ({ id: `s${index + 1}`, title: truncateTitle(item.text), body: item.text })),
  };
  return JSON.stringify(envelope);
}

function truncateTitle(text: string): string {
  const line = text.split('\n')[0] ?? text;
  return line.length > 60 ? `${line.slice(0, 60)}…` : line;
}

function truncateForLog(text: string): string {
  return text.length > 60 ? `${text.slice(0, 60)}…` : text;
}
