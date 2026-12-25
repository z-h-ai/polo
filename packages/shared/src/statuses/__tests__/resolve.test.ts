import { describe, it, expect } from 'bun:test';
import {
  SYSTEM_STATUS_LABELS,
  isUnrenamedSystemStatus,
  getStatusDisplayName,
  resolveTriggerStatus,
} from '../resolve.ts';
import type { StatusConfig } from '../types.ts';

// ----- Fixtures -----
// The five shipped defaults, exactly as storage.ts seeds them (English labels).
const DEFAULTS: StatusConfig[] = [
  { id: 'backlog', label: 'Backlog', category: 'open', isFixed: false, isDefault: true, order: 0 },
  { id: 'todo', label: 'Todo', category: 'open', isFixed: true, isDefault: false, order: 1 },
  { id: 'needs-review', label: 'Needs Review', category: 'open', isFixed: false, isDefault: true, order: 2 },
  { id: 'done', label: 'Done', category: 'closed', isFixed: true, isDefault: false, order: 3 },
  { id: 'cancelled', label: 'Cancelled', category: 'closed', isFixed: true, isDefault: false, order: 4 },
];

// A fake translator simulating the Chinese UI (the renderer's real t returns
// the flat `status.*` messages and falls back to the key).
const ZH: Record<string, string> = {
  'status.backlog': '积压',
  'status.todo': '待办',
  'status.needs-review': '待审查',
  'status.done': '完成',
  'status.cancelled': '已取消',
};
const zhT = (key: string): string => ZH[key] ?? key;
const EN: Record<string, string> = {
  'status.backlog': 'Backlog',
  'status.todo': 'Todo',
  'status.needs-review': 'Needs Review',
  'status.done': 'Done',
  'status.cancelled': 'Cancelled',
};
const enT = (key: string): string => EN[key] ?? key;

describe('the system-status table (single source for UI + facade)', () => {
  it('covers the five shipped defaults with their English labels and keys', () => {
    expect(Object.keys(SYSTEM_STATUS_LABELS).sort()).toEqual(
      ['backlog', 'cancelled', 'done', 'needs-review', 'todo'],
    );
    expect(SYSTEM_STATUS_LABELS['done']).toEqual({ label: 'Done', key: 'status.done' });
    expect(SYSTEM_STATUS_LABELS['needs-review']).toEqual({ label: 'Needs Review', key: 'status.needs-review' });
  });

  it('isUnrenamedSystemStatus: true only for unrenamed, flagged defaults', () => {
    expect(isUnrenamedSystemStatus(DEFAULTS[3]!)).toBe(true);
    // Same id/label but no fixed/default flag → NOT the translated name.
    expect(isUnrenamedSystemStatus({ id: 'done', label: 'Done' })).toBe(false);
    // Renamed default → keeps its own text.
    expect(isUnrenamedSystemStatus({ ...DEFAULTS[3]!, label: '财务复核' })).toBe(false);
    // Unknown id → never.
    expect(isUnrenamedSystemStatus({ id: 'customer-follow-up', label: 'Follow up' })).toBe(false);
  });

  it('getStatusDisplayName: translated name for unrenamed defaults, label otherwise, id last', () => {
    expect(getStatusDisplayName(DEFAULTS[3]!, zhT)).toBe('完成');
    expect(getStatusDisplayName(DEFAULTS[3]!, enT)).toBe('Done');
    expect(getStatusDisplayName({ ...DEFAULTS[3]!, label: '财务复核' }, zhT)).toBe('财务复核');
    // Custom status with a system id and the English label but unflagged → label.
    expect(getStatusDisplayName({ id: 'todo', label: 'Todo' }, zhT)).toBe('Todo');
    expect(getStatusDisplayName({ id: 'unknown', label: '' }, zhT)).toBe('unknown');
  });
});

describe('resolveTriggerStatus (POO-525)', () => {
  it('resolves an exact id with matchedBy "id"', () => {
    expect(resolveTriggerStatus('done', DEFAULTS, zhT))
      .toEqual({ ok: true, statusId: 'done', matchedBy: 'id' });
    expect(resolveTriggerStatus('needs-review', DEFAULTS, zhT))
      .toEqual({ ok: true, statusId: 'needs-review', matchedBy: 'id' });
  });

  it('matches a name ignoring surrounding whitespace and case on both sides (an unflagged custom status displays its own label)', () => {
    const statuses: StatusConfig[] = [
      { id: 'qa-signoff', label: ' QA 通过 ', category: 'open', isFixed: false, isDefault: false, order: 0 },
    ];
    expect(resolveTriggerStatus('qa 通过', statuses, zhT))
      .toEqual({ ok: true, statusId: 'qa-signoff', matchedBy: 'localizedName' });
    expect(resolveTriggerStatus('  QA 通过  ', statuses, zhT))
      .toEqual({ ok: true, statusId: 'qa-signoff', matchedBy: 'localizedName' });
  });

  it('resolves a Chinese display name the user sees (matchedBy "localizedName")', () => {
    expect(resolveTriggerStatus('完成', DEFAULTS, zhT))
      .toEqual({ ok: true, statusId: 'done', matchedBy: 'localizedName' });
    expect(resolveTriggerStatus('已取消', DEFAULTS, zhT))
      .toEqual({ ok: true, statusId: 'cancelled', matchedBy: 'localizedName' });
    expect(resolveTriggerStatus(' 积压 ', DEFAULTS, zhT))
      .toEqual({ ok: true, statusId: 'backlog', matchedBy: 'localizedName' });
  });

  it('display-name matching ignores case (an English display name also matches)', () => {
    expect(resolveTriggerStatus('done', DEFAULTS, enT))
      .toEqual({ ok: true, statusId: 'done', matchedBy: 'id' });
    // 'DONE' is not the id (exact) but IS the display name, case-insensitively.
    expect(resolveTriggerStatus('DONE', DEFAULTS, enT))
      .toEqual({ ok: true, statusId: 'done', matchedBy: 'localizedName' });
  });

  it('a custom status labelled Done resolves by LOCALIZED display name, not by its colliding raw label (zh UI)', () => {
    // zh UI: the custom status DISPLAYS 'Done'; the system done displays
    // 「完成」. The user saying 「Done」 can only mean the custom one — a
    // raw-label-first pass would wrongly see TWO label matches and report
    // an ambiguity (the system done's label text is also 'Done').
    const statuses: StatusConfig[] = [
      { id: 'custom-done', label: 'Done', category: 'closed', isFixed: false, isDefault: false, order: 0 },
      { id: 'done', label: 'Done', category: 'closed', isFixed: true, isDefault: false, order: 1 },
    ];
    expect(resolveTriggerStatus('Done', statuses, zhT))
      .toEqual({ ok: true, statusId: 'custom-done', matchedBy: 'localizedName' });
    // The exact id still wins before any name layer.
    expect(resolveTriggerStatus('done', statuses, zhT))
      .toEqual({ ok: true, statusId: 'done', matchedBy: 'id' });
  });

  it('a custom status labelled 完成 + system done → ambiguity listing both statuses (they DISPLAY identically)', () => {
    // Both statuses show 「完成」 on a zh UI — raw-label matching would
    // silently pick the custom one; display-name matching must refuse.
    const statuses: StatusConfig[] = [
      { id: 'custom-finish', label: '完成', category: 'closed', isFixed: false, isDefault: false, order: 0 },
      { id: 'done', label: 'Done', category: 'closed', isFixed: true, isDefault: false, order: 1 },
      { id: 'todo', label: 'Todo', category: 'open', isFixed: true, isDefault: false, order: 2 },
    ];
    const r = resolveTriggerStatus('完成', statuses, zhT);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBe(
        '有不止一个叫「完成」的状态，说不清是哪一个：custom-finish（完成）、done（完成）。'
        + '请先向用户确认是哪一个，确认后用状态编号重试；或换一个只对应一个状态的说法',
      );
      // Only the conflicting statuses are listed — not the whole workspace.
      expect(r.error).not.toContain('todo');
    }
    // An ambiguity at the display-name layer does NOT fall back to the label
    // layer (where the match would be unique and silently wrong).
  });

  it('with no collision, the English original still resolves by raw label (zh UI)', () => {
    // zh display names are unique here, nothing displays 'Done', so the raw
    // label layer resolves it.
    expect(resolveTriggerStatus('Done', DEFAULTS, zhT))
      .toEqual({ ok: true, statusId: 'done', matchedBy: 'label' });
  });

  it('a renamed system default no longer matches its old translation — its label still does', () => {
    const renamed: StatusConfig[] = DEFAULTS.map(s =>
      s.id === 'done' ? { ...s, label: '财务复核' } : s,
    );
    expect(resolveTriggerStatus('完成', renamed, zhT).ok).toBe(false);
    expect(resolveTriggerStatus('财务复核', renamed, zhT))
      .toEqual({ ok: true, statusId: 'done', matchedBy: 'localizedName' });
  });

  it('an unflagged custom status with a system id keeps its own text (no translation match)', () => {
    const statuses: StatusConfig[] = [
      { id: 'todo', label: 'Todo', category: 'open', isFixed: false, isDefault: false, order: 0 },
    ];
    expect(resolveTriggerStatus('待办', statuses, zhT).ok).toBe(false);
    expect(resolveTriggerStatus('Todo', statuses, zhT))
      .toEqual({ ok: true, statusId: 'todo', matchedBy: 'localizedName' });
  });

  it('a name matching multiple distinct statuses refuses (two custom statuses, same display name)', () => {
    const statuses: StatusConfig[] = [
      { id: 'done-a', label: '已完成', category: 'closed', isFixed: false, isDefault: false, order: 0 },
      { id: 'done-b', label: '已完成', category: 'closed', isFixed: false, isDefault: false, order: 1 },
    ];
    const r = resolveTriggerStatus('已完成', statuses, zhT);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBe(
        '有不止一个叫「已完成」的状态，说不清是哪一个：done-a（已完成）、done-b（已完成）。'
        + '请先向用户确认是哪一个，确认后用状态编号重试；或换一个只对应一个状态的说法',
      );
    }
  });

  it('a name matching multiple distinct statuses refuses (localized-name path)', () => {
    // A translator collapse: all defaults localize to the same string.
    const collapsingT = (): string => '完成';
    const r = resolveTriggerStatus('完成', DEFAULTS, collapsingT);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain('有不止一个叫「完成」的状态，说不清是哪一个：');
      expect(r.error).toContain('done（完成）');
      expect(r.error).toContain('请先向用户确认是哪一个，确认后用状态编号重试');
    }
  });

  it('a name matched only by an EMPTY-id status refuses with the dedicated no-usable-id error', () => {
    const statuses: StatusConfig[] = [
      { id: '', label: '已完成', category: 'closed', isFixed: false, isDefault: false, order: 0 },
      { id: 'todo', label: 'Todo', category: 'open', isFixed: true, isDefault: false, order: 1 },
    ];
    const r = resolveTriggerStatus('已完成', statuses, zhT);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBe('状态「已完成」还没有可用的编号，暂时不能用来设置触发任务');
    }
  });

  it('empty-id statuses join no matching layer and appear in no available list', () => {
    const statuses: StatusConfig[] = [
      { id: '', label: '已完成', category: 'closed', isFixed: false, isDefault: false, order: 0 },
      { id: 'todo', label: 'Todo', category: 'open', isFixed: true, isDefault: false, order: 1 },
    ];
    const r = resolveTriggerStatus('没有的', statuses, zhT);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBe('没有叫「没有的」的状态。这个工作区里可用的状态：todo（待办）');
      expect(r.error).not.toContain('已完成');
    }
  });

  it('a status with a MISSING label never throws: it lists bare by id and matches nothing by name', () => {
    const statuses = [
      { id: 'st-nolabel', category: 'closed', isFixed: false, isDefault: false, order: 0 },
      { id: 'done', label: 'Done', category: 'closed', isFixed: true, isDefault: false, order: 1 },
    ] as unknown as StatusConfig[];
    const r = resolveTriggerStatus('没有的', statuses, zhT);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      // The missing-label status is listed by its id alone (display name
      // falls back to the id) — no crash, no 'undefined' in the text.
      expect(r.error).toBe('没有叫「没有的」的状态。这个工作区里可用的状态：st-nolabel、done（完成）');
      expect(r.error).not.toContain('undefined');
    }
    expect(resolveTriggerStatus('Done', statuses, zhT))
      .toEqual({ ok: true, statusId: 'done', matchedBy: 'label' });
  });

  it('a blank ref fails with 「没有指定状态」 and the available list', () => {
    const r = resolveTriggerStatus('   ', DEFAULTS, zhT);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBe(
        '没有指定状态。这个工作区里可用的状态：'
        + 'backlog（积压）、todo（待办）、needs-review（待审查）、done（完成）、cancelled（已取消）',
      );
    }
    const empty = resolveTriggerStatus('  ', [], zhT);
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.error).toBe('没有指定状态。这个工作区里可用的状态：（还没有状态）');
    }
  });

  it('an entry with a MISSING id never throws: exact ids still resolve, its own name gets the dedicated error', () => {
    const statuses = [
      { label: '已完成', category: 'closed', isFixed: false, isDefault: false, order: 0 }, // no id
      { id: 'done', label: 'Done', category: 'closed', isFixed: true, isDefault: false, order: 1 },
    ] as unknown as StatusConfig[];
    // Exact-id resolution is untouched by the broken entry.
    expect(resolveTriggerStatus('done', statuses, zhT))
      .toEqual({ ok: true, statusId: 'done', matchedBy: 'id' });
    // The missing-id status's name matched → dedicated no-usable-id error.
    const r = resolveTriggerStatus('已完成', statuses, zhT);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBe('状态「已完成」还没有可用的编号，暂时不能用来设置触发任务');
    }
    // And it is not offered in the available list.
    const miss = resolveTriggerStatus('没有的', statuses, zhT);
    expect(miss.ok).toBe(false);
    if (!miss.ok) {
      expect(miss.error).toBe('没有叫「没有的」的状态。这个工作区里可用的状态：done（完成）');
    }
  });

  it('an entry with a NON-STRING id (number) never throws: treated like an empty-id status', () => {
    const statuses = [
      { id: 123, label: '已完成', category: 'closed', isFixed: false, isDefault: false, order: 0 },
      { id: 'done', label: 'Done', category: 'closed', isFixed: true, isDefault: false, order: 1 },
    ] as unknown as StatusConfig[];
    expect(resolveTriggerStatus('done', statuses, zhT))
      .toEqual({ ok: true, statusId: 'done', matchedBy: 'id' });
    const r = resolveTriggerStatus('已完成', statuses, zhT);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBe('状态「已完成」还没有可用的编号，暂时不能用来设置触发任务');
    }
  });

  it('a status whose label is a NON-STRING truthy value (123) never throws: listed with its id, others still resolve', () => {
    const statuses = [
      { id: 'num', label: 123, category: 'closed', isFixed: false, isDefault: false, order: 0 },
      { id: 'done', label: 'Done', category: 'closed', isFixed: true, isDefault: false, order: 1 },
    ] as unknown as StatusConfig[];
    const r = resolveTriggerStatus('没有的', statuses, zhT);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBe('没有叫「没有的」的状态。这个工作区里可用的状态：num（123）、done（完成）');
    }
    // Whatever the list renders as a name must also work as a spoken name:
    // the non-string label displays as 123, so saying 「123」 resolves to it.
    expect(resolveTriggerStatus('123', statuses, zhT))
      .toEqual({ ok: true, statusId: 'num', matchedBy: 'localizedName' });
    expect(resolveTriggerStatus('Done', statuses, zhT))
      .toEqual({ ok: true, statusId: 'done', matchedBy: 'label' });
  });

  it('an empty-id status next to a NORMAL same-named status resolves to the normal one (intentionally unlike the label resolver, which would report ambiguity)', () => {
    // The empty-id status cannot back a trigger, so it neither matches nor
    // counts toward ambiguity — the usable same-named status wins cleanly.
    const statuses: StatusConfig[] = [
      { id: '', label: '已完成', category: 'closed', isFixed: false, isDefault: false, order: 0 },
      { id: 'done', label: '已完成', category: 'closed', isFixed: false, isDefault: false, order: 1 },
    ];
    expect(resolveTriggerStatus('已完成', statuses, zhT))
      .toEqual({ ok: true, statusId: 'done', matchedBy: 'localizedName' });
  });

  it('an unknown ref fails with the full available list (id + localized name)', () => {
    const r = resolveTriggerStatus('没有的状态', DEFAULTS, zhT);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBe(
        '没有叫「没有的状态」的状态。这个工作区里可用的状态：'
        + 'backlog（积压）、todo（待办）、needs-review（待审查）、done（完成）、cancelled（已取消）',
      );
    }
  });

  it('display names equal to the id are listed bare (no （…） suffix)', () => {
    const statuses: StatusConfig[] = [
      { id: 'custom-x', label: 'custom-x', category: 'open', isFixed: false, isDefault: false, order: 0 },
      { id: 'done', label: 'Done', category: 'closed', isFixed: true, isDefault: false, order: 1 },
    ];
    const r = resolveTriggerStatus('没有的', statuses, zhT);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain('custom-x、done（完成）');
    }
  });

  it('no statuses at all fails with the empty wording', () => {
    const r = resolveTriggerStatus('完成', [], zhT);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBe('没有叫「完成」的状态。这个工作区里可用的状态：（还没有状态）');
    }
  });
});

// POO-525: the renderer imports this module BY VALUE (session-status-config
// delegates getStatusLabel here), so the electron renderer build resolves the
// subpath through @polo-ai/shared's exports map — a missing entry fails the
// vite build with "Missing ./statuses/resolve specifier" (main-process esbuild
// inlines sources and never consults the map, so only this pin catches it).
describe('the package.json exports map (POO-525)', () => {
  it('maps ./statuses/resolve → src/statuses/resolve.ts, because the renderer build resolves this subpath through the exports table', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const pkgPath = join(import.meta.dir, '..', '..', '..', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
    expect(pkg.exports['./statuses/resolve']).toBe('./src/statuses/resolve.ts');
  });
});
