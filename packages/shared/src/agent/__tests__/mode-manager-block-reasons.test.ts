/**
 * Focused coverage for localized permission-mode block reasons (ux-error-feedback).
 *
 * The reasons surface in chat as tool-block messages, so they must resolve to
 * real copy (never a bare i18n key), keep the previous interpolation contract
 * ({{mode}} / {{shortcut}} / {{tool}} / {{method}} / {{path}}), localize for
 * zh-Hans, and keep the exact English shape that downstream consumers/tests
 * rely on.
 *
 * POO-565: the read-only gate is the plan-mode overlay — checks run through
 * the constant READ_ONLY_PROBE (pure classification gate), and the copy tells
 * the agent to turn OFF the Plan mode switch instead of switching base modes.
 */
import { beforeEach, describe, expect, it } from 'bun:test';
import { i18n, setupI18n } from '../../i18n/index.ts';
import { SAFE_MODE_CONFIG, shouldAllowToolInMode, READ_ONLY_PROBE } from '../../agent/mode-manager.ts';

setupI18n();

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

describe('mode block reasons — English (canonical shape)', () => {
  it('blocked file tools explain mode + how to switch', () => {
    const result = shouldAllowToolInMode('Write', {}, READ_ONLY_PROBE);
    expect(result.allowed).toBe(false);
    if (!result.allowed) {
      expect(result.reason).toContain('File modifications are blocked in');
      expect(result.reason).toContain('Plan mode');
      expect(result.reason).toContain(SAFE_MODE_CONFIG.shortcutHint);
    }
  });

  it('mutating session tools keep the established prefix', () => {
    const result = shouldAllowToolInMode('mcp__session__update_user_preferences', {}, READ_ONLY_PROBE);
    expect(result.allowed).toBe(false);
    if (!result.allowed) {
      expect(result.reason).toContain('Session configuration changes are blocked in');
      expect(result.reason).toContain('sources and agents');
    }
  });

  it('api calls interpolate method and path', () => {
    const result = shouldAllowToolInMode('mcp__acme__api_create_thing', { method: 'POST', path: '/things' }, READ_ONLY_PROBE);
    expect(result.allowed).toBe(false);
    if (!result.allowed) {
      expect(result.reason).toContain('API POST /things is blocked in');
      // POO-566 D8: the copy now guides "submit the plan first, or turn the
      // Plan switch off" — the tail keeps the mode-switch instruction.
      expect(result.reason).toContain('turn off Plan mode');
      expect(result.reason).toContain('Submit your plan via SubmitPlan');
    }
  });

  it('api calls without a path collapse the empty interpolation (no double spaces)', () => {
    const result = shouldAllowToolInMode('mcp__acme__api_create_thing', { method: 'POST' }, READ_ONLY_PROBE);
    expect(result.allowed).toBe(false);
    if (!result.allowed) {
      expect(result.reason).not.toContain('  ');
      expect(result.reason).toContain('API POST is blocked in');
    }
  });

  // POO-566 review P1-1: the DETAILED rejection builders are the copy the
  // production paths actually hit (permission-manager / pre-tool-use pass the
  // plans/data paths), so they must carry the same SubmitPlan-or-switch-off
  // guidance as the localizedBlockReason family.
  it('Write outside plans/data (detailed main path) guides to SubmitPlan and the switch', () => {
    const result = shouldAllowToolInMode(
      'Write',
      { file_path: '/tmp/elsewhere/notes.md' },
      READ_ONLY_PROBE,
      { plansFolderPath: '/tmp/session/plans', dataFolderPath: '/tmp/session/data' }
    );
    expect(result.allowed).toBe(false);
    if (!result.allowed) {
      expect(result.reason).toContain('Write blocked');
      expect(result.reason).toContain('submit it via SubmitPlan for approval');
      expect(result.reason).toContain('turn off Plan mode');
      expect(result.reason).toContain(SAFE_MODE_CONFIG.shortcutHint);
    }
  });

  it('Bash rejection on the main path guides to SubmitPlan and the switch', () => {
    const result = shouldAllowToolInMode(
      'Bash',
      { command: 'npm install left-pad' },
      READ_ONLY_PROBE,
      { plansFolderPath: '/tmp/session/plans', dataFolderPath: '/tmp/session/data' }
    );
    expect(result.allowed).toBe(false);
    if (!result.allowed) {
      expect(result.reason).toContain('SubmitPlan');
      expect(result.reason).toContain('turn off Plan mode');
      expect(result.reason).toContain(SAFE_MODE_CONFIG.shortcutHint);
    }
  });
});

describe('mode block reasons — zh-Hans localization', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh-Hans');
  });

  it('file tool block renders the Chinese copy with mode + shortcut', () => {
    const result = shouldAllowToolInMode('Edit', {}, READ_ONLY_PROBE);
    expect(result.allowed).toBe(false);
    if (!result.allowed) {
      expect(result.reason).toContain('模式下无法修改文件');
      // POO-566 review P2: the {{mode}} VALUE substitution renders the plan
      // display name — zh-Hans reads 计划模式, never the mixed-script
      // 「Plan 模式」.
      expect(result.reason).toContain('计划模式');
      expect(result.reason).not.toMatch(/Plan\s*模式/);
      expect(result.reason).toContain(SAFE_MODE_CONFIG.shortcutHint);
      expect(result.reason).not.toContain('mode.blockReason.');
      expect(result.reason).not.toMatch(/File modifications are blocked/);
    }
  });

  it('blocked NotebookEdit falls to the generic tool template, localized', () => {
    const result = shouldAllowToolInMode('NotebookEdit', {}, READ_ONLY_PROBE);
    expect(result.allowed).toBe(false);
    if (!result.allowed) {
      expect(result.reason).toContain('NotebookEdit');
      expect(result.reason).toContain('模式下无法使用');
    }
  });

  it('session config block renders the Chinese copy', () => {
    const result = shouldAllowToolInMode('mcp__session__update_user_preferences', {}, READ_ONLY_PROBE);
    expect(result.allowed).toBe(false);
    if (!result.allowed) {
      expect(result.reason).toContain('模式下无法修改会话配置');
      expect(result.reason).toContain('数据源与智能体');
    }
  });

  it('MCP write block renders the Chinese copy', () => {
    const result = shouldAllowToolInMode('mcp__acme__write_thing', {}, READ_ONLY_PROBE);
    expect(result.allowed).toBe(false);
    if (!result.allowed) {
      expect(result.reason).toContain('MCP 写操作');
    }
  });

  it('api call block renders the Chinese copy with method/path', () => {
    const result = shouldAllowToolInMode('api_create_thing', { method: 'POST', path: '/things' }, READ_ONLY_PROBE);
    expect(result.allowed).toBe(false);
    if (!result.allowed) {
      expect(result.reason).toContain('无法调用 API（POST /things）');
    }
  });
});

describe('mode block reasons — all templates resolve in every locale', () => {
  const keys = [
    'mode.blockReason.bash',
    'mode.blockReason.fileEdit',
    'mode.blockReason.mcpWrite',
    'mode.blockReason.apiMutation',
    'mode.blockReason.apiCall',
    'mode.blockReason.sessionConfig',
    'mode.blockReason.tool',
  ];

  for (const language of ['en', 'zh-Hans', 'de', 'es', 'hu', 'ja', 'pl']) {
    it(`${language}: every template resolves (never a bare key) and keeps the mode-switch hint`, () => {
      const t = i18n.getFixedT(language);
      for (const key of keys) {
        const value = t(key, { mode: 'X', shortcut: 'S', tool: 'T', method: 'M', path: 'P' });
        expect(value).not.toBe(key);
        // Every locale must keep the actionable "how to switch" element: the
        // shortcut renders inside its brackets (parens / full-width parens).
        // A bare toContain('S') was vacuous — SubmitPlan already contains S.
        expect(value).toMatch(/[(（]S[)）]/);
        // POO-566 D8: the rejection guides toward submitting the plan first
        // (交计划或请用户关计划开关) — the SubmitPlan pointer exists in every
        // locale.
        expect(value).toContain('SubmitPlan');
      }
    });
  }
});
