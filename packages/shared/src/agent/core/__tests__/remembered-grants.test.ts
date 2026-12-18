/**
 * POO-425 (U1): pure base of remembered grants — scope keys, command grant
 * keys, the no-persist first-word list, and the four-level grant
 * normalization (`toGrantLevel`).
 */
import { describe, it, expect } from 'bun:test';
import {
  MULTI_SUBCOMMAND_TOOLS,
  NO_PERSIST_COMMAND_WORDS,
  commandGrantKey,
  parseRememberedGrantScopeKey,
  scopeKeyOf,
  toGrantLevel,
} from '../remembered-grants.ts';
import { DANGEROUS_COMMANDS } from '../permission-manager.ts';

describe('scopeKeyOf', () => {
  it('builds a versioned JSON tuple for project scopes', () => {
    const key = scopeKeyOf({ kind: 'project', productSpaceId: 'sp1', projectId: 'p1', label: '项目一' });
    const parsed = JSON.parse(key);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed[0]).toBe('remembered-grant-scope');
    expect(parsed[1]).toBe(1);
    expect(parsed[2]).toBe('project');
    expect(parsed[3]).toBe('sp1');
    expect(parsed[4]).toBe('p1');
  });

  it('builds a versioned JSON tuple for workspace scopes', () => {
    const key = scopeKeyOf({ kind: 'workspace', workspaceId: 'ws1', label: '工作区' });
    const parsed = JSON.parse(key);
    expect(parsed[0]).toBe('remembered-grant-scope');
    expect(parsed[1]).toBe(1);
    expect(parsed[2]).toBe('workspace');
    expect(parsed[3]).toBe('ws1');
  });

  it('is deterministic and separates project from workspace scopes', () => {
    const project = scopeKeyOf({ kind: 'project', productSpaceId: 'sp1', projectId: 'p1', label: 'x' });
    expect(scopeKeyOf({ kind: 'project', productSpaceId: 'sp1', projectId: 'p1', label: 'x' })).toBe(project);
    expect(scopeKeyOf({ kind: 'workspace', workspaceId: 'sp1', label: 'x' })).not.toBe(project);
  });

  it('parses its own keys and rejects foreign tuples', () => {
    expect(parseRememberedGrantScopeKey(scopeKeyOf({ kind: 'project', productSpaceId: 'sp1', projectId: 'p1', label: 'x' }))).toBe('project');
    expect(parseRememberedGrantScopeKey(scopeKeyOf({ kind: 'workspace', workspaceId: 'ws1', label: 'x' }))).toBe('workspace');
    expect(parseRememberedGrantScopeKey(JSON.stringify(['product-space', 1, 'acc', 'sp']))).toBeNull();
    expect(parseRememberedGrantScopeKey(JSON.stringify(['remembered-grant-scope', 99, 'workspace', 'ws1']))).toBeNull();
    expect(parseRememberedGrantScopeKey('not json')).toBeNull();
  });
});

describe('commandGrantKey', () => {
  it('takes the first two words for multi-subcommand tools', () => {
    expect(commandGrantKey('git status')).toEqual({ pattern: 'git status', match: 'prefix' });
    expect(commandGrantKey('git commit -m "x"')).toEqual({ pattern: 'git commit', match: 'prefix' });
    expect(commandGrantKey('npm run build')).toEqual({ pattern: 'npm run', match: 'prefix' });
    expect(commandGrantKey('docker compose up -d')).toEqual({ pattern: 'docker compose', match: 'prefix' });
    expect(commandGrantKey('pnpm install --frozen-lockfile')).toEqual({ pattern: 'pnpm install', match: 'prefix' });
  });

  it('keeps only the first word when the second word is a flag or missing', () => {
    expect(commandGrantKey('git')).toEqual({ pattern: 'git', match: 'prefix' });
    expect(commandGrantKey('git -C /tmp status')).toEqual({ pattern: 'git', match: 'prefix' });
    expect(commandGrantKey('npm --version')).toEqual({ pattern: 'npm', match: 'prefix' });
    expect(commandGrantKey('ls -la')).toEqual({ pattern: 'ls', match: 'prefix' });
    expect(commandGrantKey('rm -rf ./build')).toEqual({ pattern: 'rm', match: 'prefix' });
  });

  it('covers every tool in the multi-subcommand table', () => {
    for (const tool of MULTI_SUBCOMMAND_TOOLS) {
      expect(commandGrantKey(`${tool} sub`)).toEqual({ pattern: `${tool} sub`, match: 'prefix' });
    }
  });

  it('strips the path from the first word and lowercases it', () => {
    expect(commandGrantKey('/usr/bin/git status')).toEqual({ pattern: 'git status', match: 'prefix' });
    expect(commandGrantKey('/usr/local/bin/docker compose up')).toEqual({ pattern: 'docker compose', match: 'prefix' });
    expect(commandGrantKey('./npm run build')).toEqual({ pattern: 'npm run', match: 'prefix' });
    expect(commandGrantKey('C:\\tools\\git.exe status')).toEqual({ pattern: 'git.exe', match: 'prefix' });
    expect(commandGrantKey('GIT status')).toEqual({ pattern: 'git status', match: 'prefix' });
  });

  it('strips leading sudo/command/nohup/time wrappers', () => {
    expect(commandGrantKey('sudo rm -rf /')).toEqual({ pattern: 'rm', match: 'prefix' });
    expect(commandGrantKey('sudo apt-get update')).toEqual({ pattern: 'apt-get', match: 'prefix' });
    expect(commandGrantKey('nohup git status')).toEqual({ pattern: 'git status', match: 'prefix' });
    expect(commandGrantKey('time npm run build')).toEqual({ pattern: 'npm run', match: 'prefix' });
    expect(commandGrantKey('command cargo build')).toEqual({ pattern: 'cargo build', match: 'prefix' });
    expect(commandGrantKey('sudo nohup git status')).toEqual({ pattern: 'git status', match: 'prefix' });
    expect(commandGrantKey('sudo')).toEqual({ pattern: 'sudo', match: 'prefix' });
  });

  it('falls back to exact whole-command matching for multi-segment commands', () => {
    expect(commandGrantKey('cat a && cat b')).toEqual({ pattern: 'cat a && cat b', match: 'exact' });
    expect(commandGrantKey('echo one || echo two')).toEqual({ pattern: 'echo one || echo two', match: 'exact' });
    expect(commandGrantKey('echo a; echo b')).toEqual({ pattern: 'echo a; echo b', match: 'exact' });
    expect(commandGrantKey('ls | grep x')).toEqual({ pattern: 'ls | grep x', match: 'exact' });
    expect(commandGrantKey('echo hi\nrm -rf /')).toEqual({ pattern: 'echo hi\nrm -rf /', match: 'exact' });
    expect(commandGrantKey('echo `whoami`')).toEqual({ pattern: 'echo `whoami`', match: 'exact' });
    expect(commandGrantKey('echo $(date)')).toEqual({ pattern: 'echo $(date)', match: 'exact' });
    expect(commandGrantKey('sort < in.txt')).toEqual({ pattern: 'sort < in.txt', match: 'exact' });
    expect(commandGrantKey('cat x > out.txt')).toEqual({ pattern: 'cat x > out.txt', match: 'exact' });
    // Even dangerous multi-segment commands stay exact — never a `rm` prefix class.
    expect(commandGrantKey('rm -rf ./build && echo done')).toEqual({ pattern: 'rm -rf ./build && echo done', match: 'exact' });
  });

  it('trims surrounding whitespace before matching', () => {
    expect(commandGrantKey('  git status  ')).toEqual({ pattern: 'git status', match: 'prefix' });
  });

  it('returns an empty exact key for empty commands', () => {
    expect(commandGrantKey('')).toEqual({ pattern: '', match: 'exact' });
    expect(commandGrantKey('   ')).toEqual({ pattern: '', match: 'exact' });
  });
});

describe('NO_PERSIST_COMMAND_WORDS', () => {
  it('contains the PermissionManager dangerous list as a superset', () => {
    for (const word of DANGEROUS_COMMANDS) {
      expect(NO_PERSIST_COMMAND_WORDS.has(word)).toBe(true);
    }
  });

  it('contains the spec-named shells, interpreters and whole-class hazards', () => {
    const expected = [
      'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish',
      'eval', 'exec',
      'diskutil', 'diskpart', 'format', 'rd', 'del', 'launchctl',
      'node', 'python', 'python3', 'perl', 'ruby', 'osascript',
      'powershell', 'pwsh', 'xargs', 'find',
    ];
    for (const word of expected) {
      expect(NO_PERSIST_COMMAND_WORDS.has(word)).toBe(true);
    }
  });

  it('does not contain everyday safe first words', () => {
    expect(NO_PERSIST_COMMAND_WORDS.has('ls')).toBe(false);
    expect(NO_PERSIST_COMMAND_WORDS.has('cat')).toBe(false);
    expect(NO_PERSIST_COMMAND_WORDS.has('git')).toBe(false);
  });
});

describe('toGrantLevel', () => {
  it('maps the four buttons to the four levels', () => {
    expect(toGrantLevel(true, false)).toBe('once');
    expect(toGrantLevel(true, true)).toBe('session');
    expect(toGrantLevel(true, true, { persistent: true })).toBe('project');
    expect(toGrantLevel(false, false)).toBe('deny');
  });

  it('degrades persistent without alwaysAllow to once', () => {
    expect(toGrantLevel(true, false, { persistent: true })).toBe('once');
  });

  it('degrades persistent:false/undefined to session', () => {
    expect(toGrantLevel(true, true, { persistent: false })).toBe('session');
    expect(toGrantLevel(true, true, {})).toBe('session');
    expect(toGrantLevel(true, true, undefined)).toBe('session');
  });

  it('deny wins over every allow flag', () => {
    expect(toGrantLevel(false, true)).toBe('deny');
    expect(toGrantLevel(false, true, { persistent: true })).toBe('deny');
  });
});
