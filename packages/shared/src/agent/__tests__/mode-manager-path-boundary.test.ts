import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { shouldAllowToolInMode, extractBashWriteTarget, getPathHint } from '../../agent/mode-manager.ts';

describe('mode-manager path containment for plans/data exceptions', () => {
  let base: string;
  let plansDir: string;
  let dataDir: string;
  let siblingPlans: string;
  let siblingData: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'craft-mode-boundary-test-'));
    plansDir = join(base, 'plans');
    dataDir = join(base, 'data');
    siblingPlans = join(base, 'plans-evil', 'pwn.md');
    siblingData = join(base, 'data-bypass', 'out.json');

    mkdirSync(plansDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('allows Write inside plans folder', () => {
    const result = shouldAllowToolInMode(
      'Write',
      { file_path: join(plansDir, 'ok.md') },
      'safe',
      { plansFolderPath: plansDir, dataFolderPath: dataDir }
    );
    expect(result.allowed).toBe(true);
  });

  it('blocks Write to sibling path with plans prefix', () => {
    const result = shouldAllowToolInMode(
      'Write',
      { file_path: siblingPlans },
      'safe',
      { plansFolderPath: plansDir, dataFolderPath: dataDir }
    );
    expect(result.allowed).toBe(false);
  });

  it('blocks Bash redirect to sibling path with data prefix', () => {
    const result = shouldAllowToolInMode(
      'Bash',
      { command: `echo "x" > "${siblingData}"` },
      'safe',
      { plansFolderPath: plansDir, dataFolderPath: dataDir }
    );
    expect(result.allowed).toBe(false);
  });

  it('allows Bash redirect inside data folder', () => {
    const result = shouldAllowToolInMode(
      'Bash',
      { command: `echo "x" > "${join(dataDir, 'ok.json')}"` },
      'safe',
      { plansFolderPath: plansDir, dataFolderPath: dataDir }
    );
    expect(result.allowed).toBe(true);
  });

  it('blocks Write via symlink escape from plans folder', () => {
    if (process.platform === 'win32') return;

    const outsideDir = join(base, 'outside');
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, join(plansDir, 'escape-link'), 'dir');

    const result = shouldAllowToolInMode(
      'Write',
      { file_path: join(plansDir, 'escape-link', 'evil.md') },
      'safe',
      { plansFolderPath: plansDir, dataFolderPath: dataDir }
    );
    expect(result.allowed).toBe(false);
  });

  it('blocks Bash redirect via symlink escape from data folder', () => {
    if (process.platform === 'win32') return;

    const outsideDir = join(base, 'outside');
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, join(dataDir, 'escape-link'), 'dir');

    const result = shouldAllowToolInMode(
      'Bash',
      { command: `echo "x" > "${join(dataDir, 'escape-link', 'evil.json')}"` },
      'safe',
      { plansFolderPath: plansDir, dataFolderPath: dataDir }
    );
    expect(result.allowed).toBe(false);
  });

  it('does not treat JavaScript arrow syntax (=>) as a bash write redirect target', () => {
    const command = "node -e \"const f = (s) => s.includes('electron'); console.log(f('typecheck'))\"";
    expect(extractBashWriteTarget(command)).toBeNull();
  });

  it('keeps allowlist mismatch messaging for node -e arrow command (no write-path error)', () => {
    const command = "node -e \"const f = (s) => s.includes('electron'); console.log(f('typecheck'))\"";
    const result = shouldAllowToolInMode(
      'Bash',
      { command },
      'safe',
      { plansFolderPath: plansDir, dataFolderPath: dataDir }
    );

    expect(result.allowed).toBe(false);
    if (!result.allowed) {
      expect(result.reason).toContain('read-only allowlist');
      expect(result.reason).not.toContain('Write blocked (Explore mode) - target not in allowed folders');
    }
  });
});

// POO-380: a project session's store lives at
// `…/project-sessions/<projectId>/sessions/<sessionId>/…`. getPathHint's
// session-id extraction must read the STANDALONE `sessions/` segment — the
// pre-POO-380 `/sessions\/([^/]+)/` pattern matched inside the
// `project-sessions/` directory name, so same-project cross-session targets
// missed the hint entirely and legacy-layout targets reported the PROJECT id
// as the "current session".
describe('getPathHint project-store session id extraction (POO-380)', () => {
  const WORKSPACE = '/tmp/polo-ai/.polo-ai/workspaces/poo380-hint-ws';
  const projectId = 'prj_poo380';
  const sessionId = 'poo380-hint-curr';
  const storeDir = join(WORKSPACE, 'project-sessions', projectId, 'sessions', sessionId);
  const plansFolderPath = join(storeDir, 'plans');
  const dataFolderPath = join(storeDir, 'data');

  it('gives no Wrong session ID hint for a target inside the project store plans folder', () => {
    const target = join(plansFolderPath, 'plan.md');
    expect(getPathHint(target, plansFolderPath, dataFolderPath)).toBeNull();
  });

  it('still hints on a genuinely different session id, displaying the REAL session id (not the project id)', () => {
    const target = join(WORKSPACE, 'project-sessions', projectId, 'sessions', 'poo380-hint-other', 'plans', 'plan.md');
    expect(getPathHint(target, plansFolderPath, dataFolderPath)).toBe(
      `Hint: Wrong session ID. Current session is "${sessionId}".`,
    );
  });

  // POO-380 review P3: the model reconstructing the OLD layout
  // `<workspace>/sessions/<id>` while the session actually lives under the
  // project store writes the CURRENT session id — the id-only comparison
  // above passes, so the old code stayed silent (and pre-POO-380 code even
  // reported the project id as the "current session"). The storage root in
  // front of `sessions/<id>` tells the two apart; name the real location.
  it('hints the REAL session folder when the current session id is written under the old {workspace}/sessions layout', () => {
    const target = join(WORKSPACE, 'sessions', sessionId, 'plans', 'plan.md');
    expect(getPathHint(target, plansFolderPath, dataFolderPath)).toBe(
      `Hint: Wrong session folder. Current session folder is "${storeDir}".`,
    );
  });

  it('keeps the Wrong session ID hint for an old-layout target carrying a different session id (no project-id relapse)', () => {
    const target = join(WORKSPACE, 'sessions', 'poo380-hint-other', 'plans', 'plan.md');
    expect(getPathHint(target, plansFolderPath, dataFolderPath)).toBe(
      `Hint: Wrong session ID. Current session is "${sessionId}".`,
    );
  });

  it('handles a relative target through the standalone-sessions regex (no leading separator, ^ branch)', () => {
    const target = `project-sessions/${projectId}/sessions/${sessionId}/plans/plan.md`;
    expect(getPathHint(target, plansFolderPath, dataFolderPath)).toBe(
      `Hint: Wrong session folder. Current session folder is "${storeDir}".`,
    );
  });

  it('normalises a Windows backslash target and keeps the generic hint when the storage roots match', () => {
    const winSessionDir = 'C:\\ws\\project-sessions\\prj\\sessions\\poo380-hint-curr';
    const winPlans = `${winSessionDir}\\plans`;
    const target = `${winPlans}\\plan.md`;
    expect(getPathHint(target, winPlans, `${winSessionDir}\\data`)).toBe(
      'Hint: Files must be written to the session plans or data folder. Use plansFolderPath or dataFolderPath from <session_state>.',
    );
  });
});
