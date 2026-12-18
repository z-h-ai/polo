/**
 * POO-425 (B1): the ONE 「real head word」 parser shared by the dangerous-word
 * gate (PermissionManager.getBaseCommand), the grant key
 * (`commandGrantKey`) and the rememberability gate
 * (`commandRememberability`).
 *
 * Every row of the review probe table is pinned here: head word, first two
 * remaining words (the grant-key inputs) and the ambiguity flag.
 */
import { describe, it, expect } from 'bun:test';
import { commandHead, commandHeads, splitCommandSegments } from '../command-head.ts';

/** The head word + the first two remaining words, or '(none)'. */
function summary(command: string): { word: string | undefined; pair: [string, string?] | undefined; ambiguous: boolean } {
  const head = commandHead(command);
  return {
    word: head.word,
    pair: head.words.length >= 2 ? [head.words[0]!, head.words[1]] : head.words.length === 1 ? [head.words[0]!, undefined] : undefined,
    ambiguous: head.ambiguous,
  };
}

describe('commandHead — review probe table', () => {
  it('strips the time/nohup/command/timeout wrappers before rm/curl', () => {
    expect(summary('time rm -rf ./build')).toEqual({ word: 'rm', pair: ['rm', '-rf'], ambiguous: false });
    expect(summary('nohup rm x')).toEqual({ word: 'rm', pair: ['rm', 'x'], ambiguous: false });
    expect(summary('command rm x')).toEqual({ word: 'rm', pair: ['rm', 'x'], ambiguous: false });
    expect(summary('timeout 10 rm -rf x')).toEqual({ word: 'rm', pair: ['rm', '-rf'], ambiguous: false });
    expect(summary('time curl https://a.com')).toEqual({ word: 'curl', pair: ['curl', 'https://a.com'], ambiguous: false });
  });

  it('skips sudo/doas option values and lands on the real command', () => {
    expect(summary('sudo -u deploy git pull')).toEqual({ word: 'git', pair: ['git', 'pull'], ambiguous: false });
    expect(summary('sudo --user=deploy git pull')).toEqual({ word: 'git', pair: ['git', 'pull'], ambiguous: false });
    expect(summary('sudo -u root cat /etc/shadow')).toEqual({ word: 'cat', pair: ['cat', '/etc/shadow'], ambiguous: false });
    expect(summary('sudo -uroot rm x')).toEqual({ word: 'rm', pair: ['rm', 'x'], ambiguous: false });
    expect(summary('doas -u root rm x')).toEqual({ word: 'rm', pair: ['rm', 'x'], ambiguous: false });
    expect(summary('pkexec ls -la')).toEqual({ word: 'ls', pair: ['ls', '-la'], ambiguous: false });
  });

  it('strips to nothing for bare wrappers / shells / assignments', () => {
    for (const command of ['sudo -i', 'sudo -s', 'env', 'FOO=bar', 'exec > file', 'caffeinate']) {
      const head = commandHead(command);
      expect(head.word).toBeUndefined();
      expect(head.words).toEqual([]);
      expect(head.ambiguous).toBe(false);
    }
  });

  it('strips env/nice/timeout wrappers and assignment prefixes onto the real tool', () => {
    for (const command of ['env FOO=1 npm test', 'FOO=bar npm test', 'nice -n 10 npm test', 'timeout 30s npm test']) {
      expect(summary(command)).toEqual({ word: 'npm', pair: ['npm', 'test'], ambiguous: false });
    }
    expect(summary('env rm -rf x')).toEqual({ word: 'rm', pair: ['rm', '-rf'], ambiguous: false });
    expect(summary('nice --adjustment=10 npm test')).toEqual({ word: 'npm', pair: ['npm', 'test'], ambiguous: false });
    expect(summary('env -u FOO npm test')).toEqual({ word: 'npm', pair: ['npm', 'test'], ambiguous: false });
    expect(summary('env --unset=FOO npm test')).toEqual({ word: 'npm', pair: ['npm', 'test'], ambiguous: false });
    expect(summary('env -C /tmp npm test')).toEqual({ word: 'npm', pair: ['npm', 'test'], ambiguous: false });
    expect(summary('env FOO=1 BAR=2 npm test')).toEqual({ word: 'npm', pair: ['npm', 'test'], ambiguous: false });
  });

  it('keeps su/xargs/ssh/eval as real heads (handled by NO_PERSIST)', () => {
    expect(summary('xargs rm')).toEqual({ word: 'xargs', pair: ['xargs', 'rm'], ambiguous: false });
    expect(summary('su root -c rm x').word).toBe('su');
    expect(summary('ssh host rm x').word).toBe('ssh');
    expect(summary('eval npm test').word).toBe('eval');
  });

  it('treats wrappers that only redirect or end after flags as headless', () => {
    expect(summary('time -o f.txt npm test')).toEqual({ word: 'npm', pair: ['npm', 'test'], ambiguous: false });
    expect(summary('timeout -k 5 10 rm x')).toEqual({ word: 'rm', pair: ['rm', 'x'], ambiguous: false });
    expect(summary('ionice -c3 rm x')).toEqual({ word: 'rm', pair: ['rm', 'x'], ambiguous: false });
    expect(summary('ionice -c 2 -n 7 rm x')).toEqual({ word: 'rm', pair: ['rm', 'x'], ambiguous: false });
    expect(summary('setsid -w rm x')).toEqual({ word: 'rm', pair: ['rm', 'x'], ambiguous: false });
    expect(summary('stdbuf -o0 npm test')).toEqual({ word: 'npm', pair: ['npm', 'test'], ambiguous: false });
    expect(summary('stdbuf --output=0 npm test')).toEqual({ word: 'npm', pair: ['npm', 'test'], ambiguous: false });
    expect(summary('watch -n 5 npm test')).toEqual({ word: 'npm', pair: ['npm', 'test'], ambiguous: false });
    expect(summary('flock /tmp/lk npm test')).toEqual({ word: 'npm', pair: ['npm', 'test'], ambiguous: false });
    expect(summary('flock -w 5 /tmp/lk npm test')).toEqual({ word: 'npm', pair: ['npm', 'test'], ambiguous: false });
    expect(summary('arch -arm64 npm test')).toEqual({ word: 'npm', pair: ['npm', 'test'], ambiguous: false });
    expect(summary('gtimeout 5 rm x')).toEqual({ word: 'rm', pair: ['rm', 'x'], ambiguous: false });
    expect(summary('caffeinate -w 42 npm test')).toEqual({ word: 'npm', pair: ['npm', 'test'], ambiguous: false });
  });

  it('nests wrappers up to the layer cap', () => {
    expect(summary('sudo env FOO=1 timeout 10 rm -rf x')).toEqual({ word: 'rm', pair: ['rm', '-rf'], ambiguous: false });
    expect(summary('nohup sudo npm test')).toEqual({ word: 'npm', pair: ['npm', 'test'], ambiguous: false });
    const tooDeep = commandHead('sudo sudo sudo sudo sudo sudo sudo sudo sudo ls');
    expect(tooDeep.ambiguous).toBe(true);
    expect(tooDeep.word).toBeUndefined();
  });

  it('marks unknown wrapper options, expansions and unclosed quotes ambiguous', () => {
    // Unknown option after a wrapper whose option table does not cover it.
    expect(commandHead('sudo --unknown-flag ls').ambiguous).toBe(true);
    expect(commandHead('nice -Z 4 npm test').ambiguous).toBe(true);
    // watch --command= is flagged ambiguous by the review table.
    expect(commandHead('watch --command=5 npm test').ambiguous).toBe(true);
    // Unresolvable expansion as the head word.
    expect(commandHead('"$RUNNER" test').ambiguous).toBe(true);
    expect(commandHead('$(pick_runner) test').ambiguous).toBe(true);
    // Unclosed quote / unclosed substitution.
    expect(commandHead('echo "hi').ambiguous).toBe(true);
    expect(commandHead('echo $(date').ambiguous).toBe(true);
    expect(commandHead("echo 'unclosed").ambiguous).toBe(true);
    expect(commandHead('echo `whoami').ambiguous).toBe(true);
  });

  it('keeps plain commands unambiguous and case/path intact', () => {
    expect(summary('ls -la')).toEqual({ word: 'ls', pair: ['ls', '-la'], ambiguous: false });
    expect(summary('/usr/bin/git status')).toEqual({ word: '/usr/bin/git', pair: ['/usr/bin/git', 'status'], ambiguous: false });
    expect(summary('bash -c "npm test"')).toEqual({ word: 'bash', pair: ['bash', '-c'], ambiguous: false });
    expect(summary('GIT status').word).toBe('GIT');
    // Head word starting with '-' or a bare redirect is headless, not ambiguous.
    expect(commandHead('-x foo').word).toBeUndefined();
    expect(commandHead('-x foo').ambiguous).toBe(false);
    expect(commandHead('> out.txt').word).toBeUndefined();
    expect(commandHead('').word).toBeUndefined();
    expect(commandHead('   ').ambiguous).toBe(false);
  });
});

// ============================================================
// POO-425 review r2 probes
// ============================================================

describe('commandHead — review r2 高-1: wrappers spelled with a full path', () => {
  it('strips path-form wrappers onto the real head (basename lookup)', () => {
    for (const command of [
      '/usr/bin/env rm -rf ./build',
      '/usr/bin/time rm -rf ./build',
      '/usr/bin/nohup rm -rf ./build',
      '/usr/bin/nice rm -rf ./build',
      '/usr/bin/arch -arm64 rm -rf ./build',
      '/usr/bin/caffeinate rm -rf ./build',
      'arch -x86_64 /usr/bin/env rm -rf ./build',
      '/USR/BIN/ENV rm -rf ./build',
    ]) {
      expect(summary(command)).toEqual({ word: 'rm', pair: ['rm', '-rf'], ambiguous: false });
    }
  });

  it('strips path-form wrappers onto curl and onto the real tool', () => {
    expect(summary('/usr/bin/time curl https://a.com')).toEqual({ word: 'curl', pair: ['curl', 'https://a.com'], ambiguous: false });
    expect(summary('/usr/bin/env npm test')).toEqual({ word: 'npm', pair: ['npm', 'test'], ambiguous: false });
    expect(summary('/usr/bin/env bash scripts/build.sh')).toEqual({ word: 'bash', pair: ['bash', 'scripts/build.sh'], ambiguous: false });
  });
});

describe('commandHead — review r2 中-1: shell keyword segments', () => {
  it('marks reserved-word heads ambiguous (a condition/word list follows, not a command)', () => {
    for (const command of [
      'for f in ./cache/*', 'if true', 'while true', 'until ok', 'case $x in a', 'function f',
      '[[ -f x ]]', 'select x in a',
    ]) {
      const head = commandHead(command);
      expect(head.ambiguous).toBe(true);
      expect(head.word).toBeUndefined();
    }
  });

  it('strips leading negation, brace punctuation and list connectors onto the real command', () => {
    expect(summary('! npm test')).toEqual({ word: 'npm', pair: ['npm', 'test'], ambiguous: false });
    expect(summary('! ! npm test')).toEqual({ word: 'npm', pair: ['npm', 'test'], ambiguous: false });
    expect(summary('{ rm -rf x')).toEqual({ word: 'rm', pair: ['rm', '-rf'], ambiguous: false });
    expect(summary('then rm -rf x')).toEqual({ word: 'rm', pair: ['rm', '-rf'], ambiguous: false });
    expect(summary('do npm test')).toEqual({ word: 'npm', pair: ['npm', 'test'], ambiguous: false });
    expect(summary('else npm test')).toEqual({ word: 'npm', pair: ['npm', 'test'], ambiguous: false });
    expect(summary('elif npm test')).toEqual({ word: 'npm', pair: ['npm', 'test'], ambiguous: false });
  });

  it('a lone closer brace is headless, not a command', () => {
    const head = commandHead('}');
    expect(head.word).toBeUndefined();
    expect(head.words).toEqual([]);
    expect(head.ambiguous).toBe(false);
  });

  it('keyword stripping does not touch later words', () => {
    expect(summary('npm run -- --if-present')).toEqual({ word: 'npm', pair: ['npm', 'run'], ambiguous: false });
    expect(summary('grep for x').word).toBe('grep');
  });
});

describe('commandHead — review r2 低-1: balanced command substitution', () => {
  it('balanced $(…) no longer trips the unclosed-construct check', () => {
    expect(commandHead('git commit -m "$(cat VERSION)"').ambiguous).toBe(false);
    expect(commandHead('tar -czf backup-$(date +%F).tgz src').ambiguous).toBe(false);
    expect(commandHead('echo $(date) >> log.txt').ambiguous).toBe(false);
    expect(commandHead('echo `date`').ambiguous).toBe(false);
  });

  it('unbalanced substitutions stay ambiguous', () => {
    expect(commandHead('echo $(date').ambiguous).toBe(true);
    expect(commandHead('echo "hi $(date').ambiguous).toBe(true);
    expect(commandHead('echo `date').ambiguous).toBe(true);
  });

  it('exposes the inner substitution texts', () => {
    expect(commandHead('echo $(rm -rf x)').subs).toEqual(['rm -rf x']);
    expect(commandHead('git commit -m "$(cat VERSION)"').subs).toEqual(['cat VERSION']);
    expect(commandHead('echo `date`').subs).toEqual(['date']);
    expect(commandHead('npm test').subs).toEqual([]);
  });
});

describe('commandHead — review r2 低-2: sudo/doas option tables', () => {
  it('an option letter outside the sudo/doas tables is ambiguous', () => {
    // -a auth (authentication type) used to key as `auth`.
    expect(commandHead('sudo -a auth rm -rf ./build').ambiguous).toBe(true);
    expect(commandHead('sudo -Z npm test').ambiguous).toBe(true);
    expect(commandHead('doas -x npm test').ambiguous).toBe(true);
  });

  it('sudo -e (edit a file) is ambiguous, never a command head', () => {
    expect(commandHead('sudo -e /etc/hosts').ambiguous).toBe(true);
  });

  it('known sudo flags and value options still resolve', () => {
    expect(summary('sudo -n npm test')).toEqual({ word: 'npm', pair: ['npm', 'test'], ambiguous: false });
    expect(summary('sudo -i')).toEqual({ word: undefined, pair: undefined, ambiguous: false });
    expect(summary('sudo -u deploy git pull')).toEqual({ word: 'git', pair: ['git', 'pull'], ambiguous: false });
    expect(summary('doas -u root rm x')).toEqual({ word: 'rm', pair: ['rm', 'x'], ambiguous: false });
  });
});

describe('splitCommandSegments', () => {
  it('splits on && || ; | and newlines', () => {
    expect(splitCommandSegments('a && b')).toEqual(['a', 'b']);
    expect(splitCommandSegments('echo one || echo two')).toEqual(['echo one', 'echo two']);
    expect(splitCommandSegments('echo a; echo b')).toEqual(['echo a', 'echo b']);
    expect(splitCommandSegments('ls | grep x')).toEqual(['ls', 'grep x']);
    expect(splitCommandSegments('echo hi\nrm -rf /')).toEqual(['echo hi', 'rm -rf /']);
  });

  it('does not split inside quotes, $() or backticks', () => {
    expect(splitCommandSegments('echo "a && b"')).toEqual(['echo "a && b"']);
    expect(splitCommandSegments("echo 'a | b'")).toEqual(["echo 'a | b'"]);
    expect(splitCommandSegments('echo $(date) && rm x')).toEqual(['echo $(date)', 'rm x']);
    expect(splitCommandSegments('echo `date` ; ls')).toEqual(['echo `date`', 'ls']);
  });

  it('drops empty segments and never throws', () => {
    expect(splitCommandSegments('a &&')).toEqual(['a']);
    expect(splitCommandSegments('')).toEqual([]);
    expect(splitCommandSegments('   ')).toEqual([]);
  });
});

describe('commandHeads', () => {
  it('returns one head per segment', () => {
    const heads = commandHeads('time npm test && npm run lint');
    expect(heads).toHaveLength(2);
    expect(heads[0]?.word).toBe('npm');
    expect(heads[1]?.word).toBe('npm');
    expect(heads.every((head) => !head.ambiguous)).toBe(true);
  });

  it('flags a dangerous segment among safe ones', () => {
    const heads = commandHeads('ls && rm -rf ~/Documents/old');
    expect(heads.map((head) => head.word)).toEqual(['ls', 'rm']);
  });
});
