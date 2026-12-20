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
  commandRememberability,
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
    expect(commandGrantKey('npm --version')).toEqual({ pattern: 'npm', match: 'prefix' });
    expect(commandGrantKey('ls -la')).toEqual({ pattern: 'ls', match: 'prefix' });
    expect(commandGrantKey('rm -rf ./build')).toEqual({ pattern: 'rm', match: 'prefix' });
  });

  it('skips git global options before taking the two-word class (review r2 中-5)', () => {
    expect(commandGrantKey('git -C /tmp status')).toEqual({ pattern: 'git status', match: 'prefix' });
    expect(commandGrantKey('git -C /p push origin main')).toEqual({ pattern: 'git push', match: 'prefix' });
    expect(commandGrantKey('git --no-pager log')).toEqual({ pattern: 'git log', match: 'prefix' });
    expect(commandGrantKey('git -c core.pager=cat log')).toEqual({ pattern: 'git log', match: 'prefix' });
    // An option outside the global table is not resolvable — nothing rememberable.
    expect(commandGrantKey('git -x status')).toEqual({ pattern: '', match: 'exact' });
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
    // Backslash paths: bash lexes `\t`/`\g` as escapes (the shared lexer's
    // POSIX mode, matching catastrophic-command); cmd.exe-style paths only
    // survive verbatim on win32 where the backslash is not an escape.
    if (process.platform === 'win32') {
      expect(commandGrantKey('C:\\tools\\git.exe status')).toEqual({ pattern: 'git.exe', match: 'prefix' });
    } else {
      expect(commandGrantKey('C:/tools/git.exe status')).toEqual({ pattern: 'git.exe', match: 'prefix' });
    }
    expect(commandGrantKey('GIT status')).toEqual({ pattern: 'git status', match: 'prefix' });
  });

  it('strips leading sudo/command/nohup/time wrappers', () => {
    expect(commandGrantKey('sudo rm -rf /')).toEqual({ pattern: 'rm', match: 'prefix' });
    expect(commandGrantKey('sudo apt-get update')).toEqual({ pattern: 'apt-get', match: 'prefix' });
    expect(commandGrantKey('nohup git status')).toEqual({ pattern: 'git status', match: 'prefix' });
    expect(commandGrantKey('time npm run build')).toEqual({ pattern: 'npm run', match: 'prefix' });
    expect(commandGrantKey('command cargo build')).toEqual({ pattern: 'cargo build', match: 'prefix' });
    expect(commandGrantKey('sudo nohup git status')).toEqual({ pattern: 'git status', match: 'prefix' });
    // POO-425 review B1: a bare wrapper strips to nothing — no key at all.
    expect(commandGrantKey('sudo')).toEqual({ pattern: '', match: 'exact' });
    expect(commandGrantKey('sudo -i')).toEqual({ pattern: '', match: 'exact' });
    expect(commandGrantKey('env')).toEqual({ pattern: '', match: 'exact' });
    expect(commandGrantKey('FOO=bar')).toEqual({ pattern: '', match: 'exact' });
  });

  it('derives the key from the REAL head word (POO-425 review B1 probes)', () => {
    expect(commandGrantKey('sudo -u deploy git pull')).toEqual({ pattern: 'git pull', match: 'prefix' });
    expect(commandGrantKey('sudo --user=deploy git pull')).toEqual({ pattern: 'git pull', match: 'prefix' });
    expect(commandGrantKey('sudo -u root cat /etc/shadow')).toEqual({ pattern: 'cat', match: 'prefix' });
    expect(commandGrantKey('env FOO=1 npm test')).toEqual({ pattern: 'npm test', match: 'prefix' });
    expect(commandGrantKey('FOO=bar npm test')).toEqual({ pattern: 'npm test', match: 'prefix' });
    expect(commandGrantKey('nice -n 10 npm test')).toEqual({ pattern: 'npm test', match: 'prefix' });
    expect(commandGrantKey('timeout 30s npm test')).toEqual({ pattern: 'npm test', match: 'prefix' });
    expect(commandGrantKey('env rm -rf x')).toEqual({ pattern: 'rm', match: 'prefix' });
    expect(commandGrantKey('xargs rm')).toEqual({ pattern: 'xargs', match: 'prefix' });
    expect(commandGrantKey('watch -n 5 npm test')).toEqual({ pattern: 'npm test', match: 'prefix' });
    expect(commandGrantKey('flock /tmp/lk npm test')).toEqual({ pattern: 'npm test', match: 'prefix' });
    expect(commandGrantKey('stdbuf -o0 npm test')).toEqual({ pattern: 'npm test', match: 'prefix' });
    expect(commandGrantKey('bash -c "npm test"')).toEqual({ pattern: 'bash', match: 'prefix' });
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
      'parallel', 'expect', 'script',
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

describe('commandRememberability', () => {
  it('offers both levels for everyday safe commands (review probe table)', () => {
    for (const command of [
      'npm test', 'git status', 'git push origin main', 'git reset HEAD~1',
      'sudo -u deploy git pull', 'sudo -u root cat /etc/shadow',
      'env FOO=1 npm test', 'FOO=bar npm test', 'nice -n 10 npm test', 'timeout 30s npm test',
      'watch -n 5 npm test', 'flock /tmp/lk npm test', 'stdbuf -o0 npm test',
      '/usr/bin/git status', 'npm test && npm run lint',
    ]) {
      expect(commandRememberability(command)).toEqual({ session: true, project: true });
    }
  });

  it('offers NEITHER level for dangerous first words, in any wrapper (review probes)', () => {
    for (const command of [
      'rm -rf ./build', 'time rm -rf ./build', 'nohup rm x', 'command rm x', 'timeout 10 rm -rf x',
      'time curl https://a.com', 'env rm -rf x', 'xargs rm', 'curl https://a.com',
      'ls && rm -rf ~/Documents/old', 'npm run clean && rm -rf ./build',
      'bash -c "npm test"', 'python3 x.py',
    ]) {
      const r = commandRememberability(command);
      expect(r.session).toBe(false);
      expect(r.project).toBe(false);
      expect(r.reason).toBeDefined();
    }
  });

  it('refuses destructive two-word commands but keeps their plain forms (review L6)', () => {
    for (const command of [
      'git push --force origin main', 'git push --force-with-lease origin main', 'git push -f origin main',
      'git push --delete old', 'git push -d origin old', 'git push --all', 'git push --mirror',
      'git push origin +main', 'git push +main',
      'git reset --hard HEAD~1',
      'git clean -fd', 'git clean -f', 'git clean -dx', 'git clean --force',
      'env FOO=2 git push --force',
    ]) {
      const r = commandRememberability(command);
      expect(r.session).toBe(false);
      expect(r.project).toBe(false);
    }
    for (const command of ['git push origin main', 'git reset HEAD~1', 'git clean']) {
      expect(commandRememberability(command)).toEqual({ session: true, project: true });
    }
  });

  it('refuses unresolvable heads: bare wrappers, assignments, ambiguity', () => {
    for (const command of ['sudo -i', 'env', 'FOO=bar', 'exec > file', 'caffeinate']) {
      const r = commandRememberability(command);
      expect(r.session).toBe(false);
      expect(r.project).toBe(false);
    }
    for (const command of ['echo "unclosed', 'sudo --unknown-flag ls', 'nice -Z 4 npm test', '"$RUNNER" test']) {
      expect(commandRememberability(command).project).toBe(false);
    }
  });

  it('returns nothing rememberable for empty commands', () => {
    expect(commandRememberability('').session).toBe(false);
    expect(commandRememberability('').project).toBe(false);
    expect(commandRememberability('   ').session).toBe(false);
    expect(commandRememberability('   ').project).toBe(false);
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

describe('DESTRUCTIVE_COMMAND_RULES follow-ups (same class as reset --hard)', () => {
  const neither = (command: string) => {
    const r = commandRememberability(command);
    return r.session === false && r.project === false;
  };
  it('discarding uncommitted work is never rememberable', () => {
    for (const c of [
      'git checkout -- .',
      'git checkout -- src/a.ts',
      'git restore .',
      'git restore src/a.ts',
      'git restore --source=HEAD~1 .',
      'git stash drop',
      'git stash drop stash@{0}',
      'git stash clear',
      'git branch -D feature/x',
      'git branch --force -d feature/x',
    ]) {
      expect(neither(c)).toBe(true);
    }
  });
  it('the harmless git forms stay rememberable', () => {
    for (const c of [
      'git checkout main',
      'git checkout -b feature/x',
      'git restore --staged src/a.ts',
      'git restore -S src/a.ts',
      'git stash',
      'git stash pop',
      'git branch -d merged-branch',
      'git branch',
    ]) {
      expect(commandRememberability(c).project).toBe(true);
    }
  });
});

// ============================================================
// POO-425 review r2 — 中-5: destructive two-word spelling variants
// ============================================================

describe('DESTRUCTIVE_COMMAND_RULES r2 中-5: spelling variants', () => {
  const neither = (command: string) => {
    const r = commandRememberability(command);
    return r.session === false && r.project === false;
  };

  it('git push short option clusters and delete refspecs are destructive', () => {
    for (const c of [
      'git push -fv origin main',
      'git push -df origin main',
      'git push -fd origin main',
      'git push origin :main',
      'git push origin +:main',
      'git push origin :refs/heads/feature',
      'git push origin main:',
    ]) {
      expect(neither(c)).toBe(true);
    }
  });

  it('git global options are skipped before the subcommand', () => {
    for (const c of [
      'git -C /p push --force origin main',
      'git -c core.pager=cat push -f origin main',
      'git --git-dir=/x push -f origin main',
      'git --git-dir /x push -f origin main',
      'git --work-tree=/x reset --hard',
      'git --no-pager push --force origin main',
      'git --bare push --force origin main',
    ]) {
      expect(neither(c)).toBe(true);
    }
    expect(neither('git -C /p checkout -- .')).toBe(true);
    expect(neither('git -C /p stash clear')).toBe(true);
  });

  it('a short option outside the git global table is ambiguous', () => {
    for (const c of ['git -x status', 'git -CQ /p status', 'git --exec-path status']) {
      expect(neither(c)).toBe(true);
    }
  });

  it('unknown / abbreviated long options on push/reset/clean are destructive', () => {
    for (const c of [
      'git push --prune origin',
      'git push --force-with-lease=main:abc123 origin main',
      'git push --forc origin main',
      'git push --har origin main',
      'git reset --har',
      'git clean --forc -d',
    ]) {
      expect(neither(c)).toBe(true);
    }
  });

  it('known harmless long options and plain forms stay rememberable', () => {
    for (const c of [
      'git push --dry-run origin main',
      'git push --follow-tags',
      'git push --verbose origin main',
      'git push --quiet',
      'git reset --soft HEAD~1',
      'git reset --mixed HEAD~1',
      'git clean --dry-run',
      'git clean --quiet',
      'git -C /p status',
      'git -C /p push origin main',
      'git --git-dir=/x log',
      'git --paginate status',
    ]) {
      expect(commandRememberability(c).project).toBe(true);
    }
  });
});

// ============================================================
// POO-425 review r2 — 中-6 / 低-11 / Q-B: no-persist words + new rules
// ============================================================

describe('NO_PERSIST_COMMAND_WORDS r2 additions (中-6 / 低-11 / Q-B)', () => {
  it('contains cmd, source, dot, tee, truncate, shred, sqlite3, psql', () => {
    for (const word of ['cmd', 'source', '.', 'tee', 'truncate', 'shred', 'sqlite3', 'psql']) {
      expect(NO_PERSIST_COMMAND_WORDS.has(word)).toBe(true);
    }
  });

  it('refuses remembering for these first words', () => {
    for (const c of ['cmd /c dir', 'source ./scripts/build.sh', '. ./x.sh', 'tee /etc/hosts', 'truncate -s 0 x', 'shred f', 'sqlite3 db.sqlite', 'psql -c "select 1"']) {
      const r = commandRememberability(c);
      expect(r.session).toBe(false);
      expect(r.project).toBe(false);
    }
  });
});

describe('DESTRUCTIVE_COMMAND_RULES r2 中-6/Q-B: publish / prune / gh classes', () => {
  const neither = (command: string) => {
    const r = commandRememberability(command);
    return r.session === false && r.project === false;
  };

  it('npm publish / unpublish / deprecate are never rememberable', () => {
    for (const c of ['npm publish', 'npm publish --dry-run', 'npm unpublish left-pad', 'npm deprecate left-pad msg']) {
      expect(neither(c)).toBe(true);
    }
  });

  it('kubectl delete / drain and docker rm / rmi are never rememberable', () => {
    for (const c of ['kubectl delete pod x', 'kubectl drain node1', 'docker rm x', 'docker rmi y']) {
      expect(neither(c)).toBe(true);
    }
  });

  it('docker <group> prune is never rememberable', () => {
    for (const c of [
      'docker system prune -a',
      'docker container prune',
      'docker image prune',
      'docker volume prune',
      'docker network prune',
      'docker builder prune',
    ]) {
      expect(neither(c)).toBe(true);
    }
  });

  it('defaults write / delete are never rememberable', () => {
    for (const c of ['defaults write com.apple.finder x y', 'defaults delete com.apple.finder x']) {
      expect(neither(c)).toBe(true);
    }
  });

  it('gh pr/issue/repo/release/gist/api destructive actions are never rememberable', () => {
    for (const c of [
      'gh pr merge 12',
      'gh pr close 12',
      'gh issue close 3',
      'gh issue delete 3',
      'gh issue edit 3',
      'gh issue comment 3 -m x',
      'gh issue create -t x',
      'gh repo delete x --yes',
      'gh repo edit x',
      'gh release create v1',
      'gh release delete v1',
      'gh gist delete abc',
      'gh api repos/a/b --method DELETE',
    ]) {
      expect(neither(c)).toBe(true);
    }
  });

  it('harmless siblings of those classes stay rememberable', () => {
    for (const c of [
      'npm view left-pad',
      'npm install left-pad',
      'kubectl get pods',
      'docker ps',
      'docker system df',
      'docker image ls',
      'defaults read com.apple.finder',
      'gh pr list',
      'gh pr view 12',
      'gh repo view',
      'gh issue list',
    ]) {
      expect(commandRememberability(c).project).toBe(true);
    }
  });

  it('the accepted scope stays untouched: rebase / worktree / tag -d / npx-class', () => {
    for (const c of ['git rebase main', 'git worktree remove ../x', 'git tag -d v1', 'npx rimraf ./build', 'pnpm dlx rimraf ./build']) {
      expect(commandRememberability(c).project).toBe(true);
    }
  });
});

// ============================================================
// POO-425 review r2 — 低-1: balanced substitutions must not inherit trust
// ============================================================

describe('commandRememberability r2 低-1: substitution inner commands', () => {
  it('balanced harmless substitutions are rememberable again', () => {
    for (const c of ['git commit -m "$(cat VERSION)"', 'tar -czf backup-$(date +%F).tgz src', 'echo `date`']) {
      expect(commandRememberability(c)).toEqual({ session: true, project: true });
    }
  });

  it('a dangerous inner command kills the buttons (echo $(rm -rf x))', () => {
    for (const c of ['echo $(rm -rf x)', 'echo `rm -rf x`', 'git commit -m "$(cat x && rm -rf y)"']) {
      const r = commandRememberability(c);
      expect(r.session).toBe(false);
      expect(r.project).toBe(false);
    }
  });

  it('quoted literal operators stay text (bash does not execute them)', () => {
    // `&& rm -rf y` here is INSIDE the double quotes — a commit message, not
    // a second command; the inner substitution `cat x` is harmless.
    expect(commandRememberability('git commit -m "$(cat x) && rm -rf y"').project).toBe(true);
  });
});
