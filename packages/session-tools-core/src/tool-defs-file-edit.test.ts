/**
 * POO-450 (U6): the file-editor session tools' registration matrix — the
 * per-turn `allowFileEditAt` gate (interface B):
 *   safe 永不注册 / ask 仅本轮带点名授权时注册 / allow-all 注册 /
 *   项目 managers 策略下非管理员不注册 — the session layer folds that whole
 *   matrix into the one flag, so the flag's on/off IS the matrix; these
 *   tests pin the flag's effect on every registration surface and keep the
 *   fail-closed default true for every consumer that does not know it.
 */

import { describe, expect, it } from 'bun:test';
import {
  EDIT_FILE_AT_TOOL_NAME,
  OPEN_FILE_IN_SIDEBAR_TOOL_NAME,
  FILE_EDIT_AT_TOOL_NAME_SET,
  SESSION_TOOL_DEFS,
  getSessionToolDefs,
  getSessionToolNames,
  getSessionRegistryToolNames,
  getSessionSafeAllowedToolNames,
  getToolDefsAsJsonSchema,
} from './tool-defs.ts';

const BOTH_TOOLS = [EDIT_FILE_AT_TOOL_NAME, OPEN_FILE_IN_SIDEBAR_TOOL_NAME] as const;

describe('POO-450 U6 file-editor tool registration matrix', () => {
  it('canonical registry declares both tools (registry mode, safeMode allow)', () => {
    for (const name of BOTH_TOOLS) {
      const def = SESSION_TOOL_DEFS.find(d => d.name === name);
      expect(def).toBeDefined();
      expect(def!.executionMode).toBe('registry');
      expect(def!.safeMode).toBe('allow');
      expect(def!.handler).toBeDefined();
      expect(typeof def!.handler).toBe('function');
    }
    // edit_file_at writes (not read-only); open_file_in_sidebar is read-only.
    const editDef = SESSION_TOOL_DEFS.find(d => d.name === EDIT_FILE_AT_TOOL_NAME)!;
    const openDef = SESSION_TOOL_DEFS.find(d => d.name === OPEN_FILE_IN_SIDEBAR_TOOL_NAME)!;
    expect(editDef.readOnly).toBe(false);
    expect(openDef.readOnly).toBe(true);
  });

  it('does not register either tool by default (fail closed — safe/ask-without-grant turns)', () => {
    const names = getSessionToolNames();
    for (const name of BOTH_TOOLS) {
      expect(names.has(name)).toBe(false);
    }
    // Every default view keeps the exact previous tool set.
    expect(getSessionRegistryToolNames().has(EDIT_FILE_AT_TOOL_NAME)).toBe(false);
    expect(getSessionSafeAllowedToolNames({ prefix: 'mcp__session__' }).has('mcp__session__edit_file_at')).toBe(false);
  });

  it('registers both tools only when allowFileEditAt is on (armed turns: ask-with-grant / allow-all)', () => {
    const defs = getSessionToolDefs({ allowFileEditAt: true });
    const names = defs.map(d => d.name);
    for (const name of BOTH_TOOLS) {
      expect(names.includes(name)).toBe(true);
    }
    // The safe-mode allowlist follows the same gate.
    const safeAllowed = getSessionSafeAllowedToolNames({ allowFileEditAt: true, prefix: 'mcp__session__' });
    expect(safeAllowed.has('mcp__session__edit_file_at')).toBe(true);
    expect(safeAllowed.has('mcp__session__open_file_in_sidebar')).toBe(true);
  });

  it('allowFileEditAt and projectFilesWritable gate independently (the session layer folds the matrix)', () => {
    const armedWritable = getSessionToolDefs({ allowFileEditAt: true, projectFilesWritable: true }).map(d => d.name);
    expect(armedWritable.includes(EDIT_FILE_AT_TOOL_NAME)).toBe(true);
    // The other project WRITE tools stay governed by their own probe.
    expect(armedWritable.includes('upload_project_files')).toBe(false); // allowProjectContext false

    const disarmed = getSessionToolDefs({ allowFileEditAt: false, projectFilesWritable: true }).map(d => d.name);
    expect(disarmed.includes(EDIT_FILE_AT_TOOL_NAME)).toBe(false);
  });

  it('json schema conversion respects the allowFileEditAt filter', () => {
    const off = getToolDefsAsJsonSchema({ prefix: 'mcp__session__' }).map(d => d.name);
    expect(off.includes('mcp__session__edit_file_at')).toBe(false);
    expect(off.includes('mcp__session__open_file_in_sidebar')).toBe(false);

    const on = getToolDefsAsJsonSchema({ prefix: 'mcp__session__', allowFileEditAt: true }).map(d => d.name);
    expect(on.includes('mcp__session__edit_file_at')).toBe(true);
    expect(on.includes('mcp__session__open_file_in_sidebar')).toBe(true);
  });

  it('FILE_EDIT_AT_TOOL_NAME_SET lists exactly the two tools', () => {
    expect([...FILE_EDIT_AT_TOOL_NAME_SET].sort()).toEqual([...BOTH_TOOLS].sort());
  });
});

describe('POO-450 U6 file-editor tool schema shapes', () => {
  it('edit_file_at requires file + 1..50 edits + scope, and rejects unknown keys', () => {
    const def = SESSION_TOOL_DEFS.find(d => d.name === EDIT_FILE_AT_TOOL_NAME)!;
    const validEdits = [{ anchor: { kind: 'text', line: 1, col: 1 }, find: 'x', set: { text: 'y' } }];
    expect(() => def.inputSchema.parse({})).toThrow();
    expect(() => def.inputSchema.parse({ file: '/a.md', edits: [], scope: 'selection' })).toThrow();
    expect(() => def.inputSchema.parse({ file: '/a.md', edits: validEdits })).toThrow(); // scope required
    expect(() => def.inputSchema.parse({ file: '/a.md', edits: validEdits, scope: 'whole' })).toThrow(); // bad scope
    expect(() => def.inputSchema.parse({ file: '/a.md', edits: validEdits, scope: 'selection', note: 'n', needsReply: true, forkOnWrite: true })).not.toThrow();
    expect(() => def.inputSchema.parse({ file: '/a.md', edits: validEdits, scope: 'rule', extra: 1 })).toThrow(); // strict
    const fiftyOne = Array.from({ length: 51 }, (_, i) => ({ ...validEdits[0], find: `x${i}` }));
    expect(() => def.inputSchema.parse({ file: '/a.md', edits: fiftyOne, scope: 'rule' })).toThrow();
  });

  it('edit_file_at anchors mirror the shared protocol shapes (pdf/whole-file/xlsx-value)', () => {
    const def = SESSION_TOOL_DEFS.find(d => d.name === EDIT_FILE_AT_TOOL_NAME)!;
    expect(() => def.inputSchema.parse({ file: '/a.pdf', edits: [{ anchor: { kind: 'pdf', pageNumber: 5 }, set: { text: 'x' } }], scope: 'selection' })).not.toThrow();
    expect(() => def.inputSchema.parse({ file: '/a.xlsx', edits: [{ anchor: { kind: 'xlsx', sheetName: 'S', range: 'A1' }, set: { value: 42 } }], scope: 'rule' })).not.toThrow();
    expect(() => def.inputSchema.parse({ file: '/a.md', edits: [{ anchor: { kind: 'whole-file' }, find: '2026', set: { text: '2027' }, max: 200 }], scope: 'rule' })).not.toThrow();
    expect(() => def.inputSchema.parse({ file: '/a.md', edits: [{ anchor: { kind: 'nope' }, set: { text: 'x' } }], scope: 'rule' })).toThrow();
    expect(() => def.inputSchema.parse({ file: '/a.xlsx', edits: [{ anchor: { kind: 'xlsx', sheetName: 'S', range: 'A1' }, set: { value: 42 }, max: 201 }], scope: 'rule' })).toThrow();
  });

  it('open_file_in_sidebar takes path (+ optional title) and nothing else', () => {
    const def = SESSION_TOOL_DEFS.find(d => d.name === OPEN_FILE_IN_SIDEBAR_TOOL_NAME)!;
    expect(() => def.inputSchema.parse({})).toThrow();
    expect(() => def.inputSchema.parse({ path: '/a.md' })).not.toThrow();
    expect(() => def.inputSchema.parse({ path: '/a.md', title: '对照' })).not.toThrow();
    expect(() => def.inputSchema.parse({ path: '/a.md', forkOnWrite: true })).toThrow();
  });

  it('tool descriptions carry the model-side contract (one-file rule, validate-before-write, no-retry)', () => {
    const editDef = SESSION_TOOL_DEFS.find(d => d.name === EDIT_FILE_AT_TOOL_NAME)!;
    expect(editDef.description).toContain('MUST be exactly the file the user named');
    expect(editDef.description).toContain('Write/Edit/Bash');
    expect(editDef.description).toContain('BEFORE anything is written');
    expect(editDef.description).toContain('NEVER retried automatically');
    expect(editDef.description).toContain('never edited in place');

    const openDef = SESSION_TOOL_DEFS.find(d => d.name === OPEN_FILE_IN_SIDEBAR_TOOL_NAME)!;
    expect(openDef.description).toContain('read-only');
  });
});
