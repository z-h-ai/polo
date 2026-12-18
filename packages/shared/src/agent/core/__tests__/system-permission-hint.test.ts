/**
 * POO-425 (U7, spec rule 11, design point f): `buildSystemPermissionHint` —
 * the append-only「被系统拒绝后解释」hint. The context is an explicit
 * parameter, so every case runs on any dev machine without touching the
 * real HOME, /Volumes, or TCC state.
 */
import { describe, it, expect } from 'bun:test';
import {
  buildSystemPermissionHookOutput,
  buildSystemPermissionHint,
  defaultSystemPermissionHintContext,
  type SystemPermissionHintContext,
} from '../system-permission-hint.ts';

const HOME = '/Users/alice';

const DARWIN: SystemPermissionHintContext = {
  platform: 'darwin',
  home: HOME,
  startupVolumeName: 'Macintosh HD',
};
const DARWIN_REAL_HOME: SystemPermissionHintContext = {
  platform: 'darwin',
  home: HOME,
  homeReal: '/Users/real-alice',
  startupVolumeName: 'Macintosh HD',
};
const WIN32: SystemPermissionHintContext = { platform: 'win32', home: 'C:\\Users\\Bob' };
const LINUX: SystemPermissionHintContext = { platform: 'linux', home: '/home/carol' };

const permissionError = 'EACCES: permission denied';

describe('buildSystemPermissionHint — hits', () => {
  it('bash: `cat ~/Downloads/x.txt` reported as Operation not permitted', () => {
    const hint = buildSystemPermissionHint(
      'Bash',
      { command: 'cat ~/Downloads/x.txt' },
      'cat: /Users/alice/Downloads/x.txt: Operation not permitted',
      DARWIN,
    );
    expect(hint).not.toBeNull();
    expect(hint).toContain(`"${HOME}/Downloads/x.txt"`);
  });

  it('bash: `ls /Volumes/USB` reported as Permission denied (external volume)', () => {
    const hint = buildSystemPermissionHint(
      'bash',
      { command: 'ls /Volumes/USB' },
      'ls: /Volumes/USB: Permission denied',
      DARWIN,
    );
    expect(hint).not.toBeNull();
    expect(hint).toContain('"/Volumes/USB"');
  });

  it('Read: file_path under Documents with EACCES', () => {
    const hint = buildSystemPermissionHint(
      'Read',
      { file_path: `${HOME}/Documents/report.pdf` },
      'EACCES: permission denied, open \'/Users/alice/Documents/report.pdf\'',
      DARWIN,
    );
    expect(hint).not.toBeNull();
    expect(hint).toContain(`"${HOME}/Documents/report.pdf"`);
  });

  it('file tool path in an app container matches the app-data catalog', () => {
    const hint = buildSystemPermissionHint(
      'read',
      { path: `${HOME}/Library/Containers/com.tencent.xinWeChat/Data/Library/Message/db.sqlite` },
      'EPERM: operation not permitted',
      DARWIN,
    );
    expect(hint).not.toBeNull();
    expect(hint).toContain(`${HOME}/Library/Containers/com.tencent.xinWeChat`);
  });

  it('Pi lowercase names and MultiEdit spellings are candidate file tools', () => {
    expect(
      buildSystemPermissionHint('write', { path: `${HOME}/Desktop/notes.md` }, 'EACCES: permission denied', DARWIN),
    ).not.toBeNull();
    expect(
      buildSystemPermissionHint('multi_edit', { file_path: `${HOME}/Desktop/a.md` }, 'EACCES: permission denied', DARWIN),
    ).not.toBeNull();
    expect(
      buildSystemPermissionHint('notebookedit', { notebook_path: `${HOME}/Downloads/x.ipynb` }, 'EACCES: permission denied', DARWIN),
    ).not.toBeNull();
  });

  it('the hint tells the model to explain in plain language and not retry', () => {
    const hint = buildSystemPermissionHint(
      'Read',
      { file_path: `${HOME}/Downloads/x.txt` },
      'EACCES: permission denied',
      DARWIN,
    );
    expect(hint).toContain('System Settings → Privacy & Security (系统设置 → 隐私与安全性)');
    expect(hint).toContain('plain language');
    expect(hint).toContain('Do not retry, do not try another path, and do not work around it.');
  });
});

describe('buildSystemPermissionHint — misses', () => {
  it('non-macOS platforms never hint', () => {
    const input = { file_path: `${HOME}/Downloads/x.txt` };
    expect(buildSystemPermissionHint('Read', input, permissionError, WIN32)).toBeNull();
    expect(buildSystemPermissionHint('Read', input, permissionError, LINUX)).toBeNull();
    expect(
      buildSystemPermissionHint('Bash', { command: 'cat ~/Downloads/x.txt' }, 'Operation not permitted', WIN32),
    ).toBeNull();
  });

  it('error text that is not permission-class never hints', () => {
    expect(
      buildSystemPermissionHint('Read', { file_path: `${HOME}/Downloads/x.txt` }, 'No such file or directory', DARWIN),
    ).toBeNull();
    expect(
      buildSystemPermissionHint('Bash', { command: 'cat ~/Downloads/x.txt' }, 'cat: file too large', DARWIN),
    ).toBeNull();
  });

  it('paths outside the protected locations never hint', () => {
    expect(
      buildSystemPermissionHint('Read', { file_path: `${HOME}/project/a.ts` }, permissionError, DARWIN),
    ).toBeNull();
    expect(
      buildSystemPermissionHint('Bash', { command: 'cat ~/project/a.ts' }, 'Permission denied', DARWIN),
    ).toBeNull();
    // The home directory itself is not a protected location.
    expect(buildSystemPermissionHint('Bash', { command: 'ls ~' }, 'Operation not permitted', DARWIN)).toBeNull();
  });

  it('MCP tools never hint, even with a protected path', () => {
    expect(
      buildSystemPermissionHint(
        'mcp__filesystem__read_file',
        { path: `${HOME}/Downloads/x.txt` },
        permissionError,
        DARWIN,
      ),
    ).toBeNull();
    expect(
      buildSystemPermissionHint('web_fetch', { url: `${HOME}/Downloads/x.txt` }, permissionError, DARWIN),
    ).toBeNull();
  });

  it('missing input for a file tool never hints', () => {
    expect(buildSystemPermissionHint('Read', null, permissionError, DARWIN)).toBeNull();
    expect(buildSystemPermissionHint('Read', undefined, permissionError, DARWIN)).toBeNull();
    expect(buildSystemPermissionHint('Read', {}, permissionError, DARWIN)).toBeNull();
    expect(buildSystemPermissionHint('Write', { other_key: `${HOME}/Downloads/x.txt` }, permissionError, DARWIN)).toBeNull();
  });

  it('bash with a relative command path never hints', () => {
    expect(buildSystemPermissionHint('Bash', { command: 'cat x.txt' }, 'Permission denied', DARWIN)).toBeNull();
  });
});

describe('buildSystemPermissionHint — normalization details', () => {
  it('strips surrounding quotes from command and error literals', () => {
    const hint = buildSystemPermissionHint(
      'Bash',
      { command: 'cat "/Users/alice/Downloads/my file.txt"' },
      'cat: /Users/alice/Downloads/my file.txt: Operation not permitted',
      DARWIN,
    );
    expect(hint).toContain(`"${HOME}/Downloads/my file.txt"`);
  });

  it('trims trailing punctuation glued on by error sentences', () => {
    const hint = buildSystemPermissionHint(
      'Read',
      { file_path: `${HOME}/Desktop/a.png` },
      `failed to open ${HOME}/Desktop/a.png. Permission denied.`,
      DARWIN,
    );
    expect(hint).toContain(`"${HOME}/Desktop/a.png"`);
  });

  it('expands $HOME and ${HOME} spellings from the command-line fallback', () => {
    // Review r2 中-2: the error (`ls: .: …`) names no usable path literal, so
    // the command line decides — and its $HOME spellings must expand.
    expect(
      buildSystemPermissionHint('Bash', { command: 'cat $HOME/Downloads/a.txt' }, 'ls: .: Permission denied', DARWIN),
    ).toContain(`"${HOME}/Downloads/a.txt"`);
    expect(
      buildSystemPermissionHint('Bash', { command: 'cat "${HOME}/Downloads/a.txt"' }, 'ls: .: Permission denied', DARWIN),
    ).toContain(`"${HOME}/Downloads/a.txt"`);
  });

  it('rewrites candidates entering through the home realpath', () => {
    const hint = buildSystemPermissionHint(
      'Read',
      { file_path: '/Users/real-alice/Downloads/x.txt' },
      permissionError,
      DARWIN_REAL_HOME,
    );
    expect(hint).not.toBeNull();
    // The hint spells the path the way the catalog knows it (via `home`).
    expect(hint).toContain(`"${HOME}/Downloads/x.txt"`);
  });

  it('error markers match case-insensitively', () => {
    expect(
      buildSystemPermissionHint('Read', { file_path: `${HOME}/Downloads/x.txt` }, 'EACCES: PERMISSION DENIED', DARWIN),
    ).not.toBeNull();
    expect(
      buildSystemPermissionHint(
        'Bash',
        { command: 'ls ~/Downloads' },
        'ls: /Users/alice/Downloads: Operation Not Permitted',
        DARWIN,
      ),
    ).not.toBeNull();
  });

  it('excludes the startup volume but hits other /Volumes mounts', () => {
    expect(
      buildSystemPermissionHint(
        'Bash',
        { command: 'ls "/Volumes/Macintosh HD/tmp"' },
        'ls: "/Volumes/Macintosh HD/tmp": Permission denied',
        DARWIN,
      ),
    ).toBeNull();
    expect(
      buildSystemPermissionHint(
        'Bash',
        { command: 'ls /Volumes/backup/photos' },
        'ls: /Volumes/backup/photos: Permission denied',
        DARWIN,
      ),
    ).not.toBeNull();
  });

  it('returns null (never throws) when the input object fights back', () => {
    const hostileInput: Record<string, unknown> = {};
    Object.defineProperty(hostileInput, 'file_path', {
      enumerable: true,
      get() {
        throw new Error('hostile getter');
      },
    });
    expect(buildSystemPermissionHint('Read', hostileInput, permissionError, DARWIN)).toBeNull();
  });
});

describe('buildSystemPermissionHookOutput — Claude hook shape', () => {
  it('hit returns continue + PostToolUse additionalContext', () => {
    const out = buildSystemPermissionHookOutput(
      'Read',
      { file_path: `${HOME}/Downloads/x.txt` },
      'EACCES: permission denied',
      'PostToolUse',
      DARWIN,
    );
    expect(out).not.toBeNull();
    expect(out?.continue).toBe(true);
    expect(out?.hookSpecificOutput.hookEventName).toBe('PostToolUse');
    expect(out?.hookSpecificOutput.additionalContext).toContain('System Settings → Privacy & Security');
  });

  it('PostToolUseFailure passes its event name through and reads the error string', () => {
    const out = buildSystemPermissionHookOutput(
      'Bash',
      { command: 'ls /Volumes/USB' },
      'ls: /Volumes/USB: Permission denied',
      'PostToolUseFailure',
      DARWIN,
    );
    expect(out?.hookSpecificOutput.hookEventName).toBe('PostToolUseFailure');
    expect(out?.hookSpecificOutput.additionalContext).toContain('"/Volumes/USB"');
  });

  it('Bash-shaped tool responses are judged on their STDERR half only', () => {
    // Review r2 中-2: stdout (even quoting permission errors verbatim) is
    // never scanned; a non-empty stderr is the failure signal that is judged.
    const out = buildSystemPermissionHookOutput(
      'Bash',
      { command: 'ls ~/Downloads' },
      { stdout: 'ok', stderr: `ls: ${HOME}/Downloads: Operation not permitted`, interrupted: false, isImage: false },
      'PostToolUse',
      DARWIN,
    );
    expect(out?.hookSpecificOutput.additionalContext).toContain(`${HOME}/Downloads`);
  });

  it('stdout-only permission text in a Bash-shaped response never hints', () => {
    expect(
      buildSystemPermissionHookOutput(
        'Bash',
        { command: 'cat ~/Desktop/notes.md' },
        {
          stdout: `EACCES: permission denied, open '${HOME}/Desktop/x'`,
          stderr: '',
          interrupted: false,
          isImage: false,
        },
        'PostToolUse',
        DARWIN,
      ),
    ).toBeNull();
  });

  it('object responses without a stderr field carry no failure signal and never hint', () => {
    expect(
      buildSystemPermissionHookOutput(
        'Read',
        { file_path: `${HOME}/Documents/x.txt` },
        { isError: true, message: `EACCES: permission denied, open '${HOME}/Documents/x.txt'` },
        'PostToolUse',
        DARWIN,
      ),
    ).toBeNull();
    expect(
      buildSystemPermissionHookOutput(
        'Grep',
        { pattern: 'EACCES', path: `${HOME}/Documents/proj/test` },
        {
          mode: 'content',
          filenames: [`${HOME}/Documents/proj/test/errors.test.ts`],
          numFiles: 1,
          output: `${HOME}/Documents/proj/test/fixtures.log:3: Error: EACCES: permission denied`,
        },
        'PostToolUse',
        DARWIN,
      ),
    ).toBeNull();
  });

  it('miss returns null so the hook stays hands-off', () => {
    expect(
      buildSystemPermissionHookOutput('Read', { file_path: `${HOME}/project/a.ts` }, 'EACCES: permission denied', 'PostToolUse', DARWIN),
    ).toBeNull();
    expect(
      buildSystemPermissionHookOutput('Read', { file_path: `${HOME}/Downloads/x.txt` }, 'No such file or directory', 'PostToolUse', DARWIN),
    ).toBeNull();
    expect(
      buildSystemPermissionHookOutput('mcp__x__y', { path: `${HOME}/Downloads/x.txt` }, 'EACCES: permission denied', 'PostToolUse', DARWIN),
    ).toBeNull();
  });

  it('a string response is judged only when it OPENS with an error marker', () => {
    // Review r2 中-2: a bare-string tool_response is the whole output — no
    // stdout/stderr split — so it is judged only when it opens like a
    // failure (宁可漏触发).
    expect(
      buildSystemPermissionHookOutput(
        'Read',
        { file_path: `${HOME}/Documents/x.txt` },
        `EACCES: permission denied, open '${HOME}/Documents/x.txt'`,
        'PostToolUse',
        DARWIN,
      ),
    ).not.toBeNull();
    expect(
      buildSystemPermissionHookOutput(
        'Bash',
        { command: 'cat ~/Desktop/notes.md' },
        `# Common Node errors\nEACCES: permission denied, open '${HOME}/Desktop/x'`,
        'PostToolUse',
        DARWIN,
      ),
    ).toBeNull();
    expect(
      buildSystemPermissionHookOutput(
        'Bash',
        { command: 'ssh host' },
        'Permission denied (publickey)',
        'PostToolUse',
        DARWIN,
      ),
    ).toBeNull();
  });
});

describe('review r2 中-2 — structured error matching, no substring hits', () => {
  // Probe fixtures from the r2 review (probe-hint.ts), as pure-function cases.

  it('bash output that merely MENTIONS EACCES (cat of a Desktop note) never hints', () => {
    expect(
      buildSystemPermissionHint(
        'Bash',
        { command: 'cat ~/Desktop/notes.md' },
        "# Common Node errors\nEACCES: permission denied, open '/usr/local/lib/node_modules'\nfix: use a prefix",
        DARWIN,
      ),
    ).toBeNull();
  });

  it('grep result lines quoting permission errors never hint', () => {
    expect(
      buildSystemPermissionHint(
        'Bash',
        { command: 'grep -rn "permission denied" ~/Documents/logs' },
        '~/Documents/logs/app-01.log:12: ssh: Permission denied (publickey)\n~/Documents/logs/app-02.log:40: open failed: Permission denied',
        DARWIN,
      ),
    ).toBeNull();
  });

  it('git SSH auth failure inside a Documents project never hints (no misattribution)', () => {
    expect(
      buildSystemPermissionHint(
        'Bash',
        { command: 'cd ~/Documents/proj && git pull' },
        'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.',
        DARWIN,
      ),
    ).toBeNull();
  });

  it('npm -g EACCES on /usr/local never blames the Documents cwd', () => {
    expect(
      buildSystemPermissionHint(
        'Bash',
        { command: 'cd ~/Documents/proj && npm install -g foo' },
        "npm ERR! Error: EACCES: permission denied, mkdir '/usr/local/lib/node_modules/foo'",
        DARWIN,
      ),
    ).toBeNull();
  });

  it('cp whose DESTINATION is denied never blames the Desktop source', () => {
    expect(
      buildSystemPermissionHint(
        'Bash',
        { command: 'cp ~/Desktop/a.txt /usr/local/bin/a' },
        'cp: /usr/local/bin/a: Permission denied',
        DARWIN,
      ),
    ).toBeNull();
  });

  it('echo printing a permission-token line never hints', () => {
    expect(
      buildSystemPermissionHint('Bash', { command: 'echo "Error: EACCES ~/Desktop/x"' }, 'Error: EACCES ~/Desktop/x\n', DARWIN),
    ).toBeNull();
  });

  it('a bare errno fragment inside a word (steperm) never hints', () => {
    expect(
      buildSystemPermissionHint('Bash', { command: 'cat ~/Desktop/dict.txt' }, 'steperm\nneperm\n', DARWIN),
    ).toBeNull();
  });

  it('curl 403 / Forbidden and S3-style Access Denied never hint', () => {
    expect(
      buildSystemPermissionHint('Bash', { command: 'curl -fsSL https://x' }, 'HTTP 403 Forbidden', DARWIN),
    ).toBeNull();
    expect(
      buildSystemPermissionHint('Bash', { command: 'curl -s https://x.com > ~/Downloads/page.html' }, '    <p>Permission denied</p>', DARWIN),
    ).toBeNull();
    expect(
      buildSystemPermissionHint('Bash', { command: 'aws s3 cp s3://bucket/x ~/Downloads/x' }, 'Access Denied', DARWIN),
    ).toBeNull();
  });

  it('ssh password / sudo prompts never hint', () => {
    expect(
      buildSystemPermissionHint('Bash', { command: 'ssh host' }, 'host: Permission denied (password)', DARWIN),
    ).toBeNull();
    expect(
      buildSystemPermissionHint('Bash', { command: 'sudo rm ~/Desktop/x' }, 'sudo: a password is required', DARWIN),
    ).toBeNull();
    expect(
      buildSystemPermissionHint('Bash', { command: 'sudo rm ~/Desktop/x' }, 'user is not in the sudoers file', DARWIN),
    ).toBeNull();
  });

  // The r2 probe fixtures spell the user `/Users/me`; a dedicated context
  // keeps those literals consistent (error paths must live under `home`).
  const ME: SystemPermissionHintContext = { ...DARWIN, home: '/Users/me' };
  const M = '/Users/me';

  it('trigger: shell-style cat on a Desktop file', () => {
    const hint = buildSystemPermissionHint(
      'Bash',
      { command: 'cat ~/Desktop/AUF.md' },
      `cat: ${M}/Desktop/AUF.md: Operation not permitted`,
      ME,
    );
    expect(hint).not.toBeNull();
    expect(hint).toContain(`"${M}/Desktop/AUF.md"`);
  });

  it('trigger: shell-style ls on Downloads', () => {
    const hint = buildSystemPermissionHint(
      'Bash',
      { command: 'ls ~/Downloads' },
      `ls: ${M}/Downloads: Operation not permitted`,
      ME,
    );
    expect(hint).not.toBeNull();
    expect(hint).toContain(`"${M}/Downloads"`);
  });

  it('trigger: Read tool with a Node errno and quoted path', () => {
    const hint = buildSystemPermissionHint(
      'Read',
      { file_path: '~/Documents/x.txt' },
      `EACCES: permission denied, open '${M}/Documents/x.txt'`,
      ME,
    );
    expect(hint).not.toBeNull();
    expect(hint).toContain(`"${M}/Documents/x.txt"`);
  });

  it('trigger: Python PermissionError errno names the Desktop path', () => {
    const hint = buildSystemPermissionHint(
      'Bash',
      { command: 'python3 t.py' },
      `PermissionError: [Errno 1] Operation not permitted: '${M}/Desktop/x'`,
      ME,
    );
    expect(hint).not.toBeNull();
    expect(hint).toContain(`"${M}/Desktop/x"`);
  });

  it('trigger: shell error with a non-path operand falls back to the command line', () => {
    const hint = buildSystemPermissionHint(
      'Bash',
      { command: 'cd ~/Documents/proj && ls' },
      'ls: .: Operation not permitted',
      DARWIN,
    );
    expect(hint).not.toBeNull();
    expect(hint).toContain(`"${HOME}/Documents/proj"`);
  });

  it('trigger: quoted shell operand with spaces (Claude Bash stderr spelling)', () => {
    const hint = buildSystemPermissionHint(
      'Bash',
      { command: 'ls "/Users/u/Desktop/My Folder"' },
      'ls: "/Users/u/Desktop/My Folder": Operation not permitted',
      { ...DARWIN, home: '/Users/u' },
    );
    expect(hint).not.toBeNull();
    expect(hint).toContain('"/Users/u/Desktop/My Folder"');
  });

  it('Pi find tool is a candidate file tool (review r2 低-10)', () => {
    const hint = buildSystemPermissionHint(
      'find',
      { pattern: '*', path: `${HOME}/Library/Mail` },
      `EACCES: permission denied, scandir '${HOME}/Library/Mail'`,
      DARWIN,
    );
    expect(hint).not.toBeNull();
    expect(hint).toContain(`${HOME}/Library/Mail`);
  });
});

describe('defaultSystemPermissionHintContext — never throws (review r2 低-10)', () => {
  it('returns null or a well-formed context and never throws', () => {
    let ctx: SystemPermissionHintContext | null | undefined;
    expect(() => {
      ctx = defaultSystemPermissionHintContext();
    }).not.toThrow();
    if (ctx) {
      expect(['darwin', 'win32', 'linux']).toContain(ctx.platform);
      expect(ctx.home.length).toBeGreaterThan(0);
    }
  });

  it('a null context (homedir unavailable) never hints and never throws', () => {
    expect(
      buildSystemPermissionHint('Read', { file_path: `${HOME}/Downloads/x.txt` }, 'EACCES: permission denied', null),
    ).toBeNull();
    expect(
      buildSystemPermissionHint('Bash', { command: 'ls ~/Downloads' }, 'ls: /Users/alice/Downloads: Operation not permitted', null),
    ).toBeNull();
    expect(() =>
      buildSystemPermissionHookOutput('Read', { file_path: `${HOME}/Downloads/x.txt` }, 'EACCES: permission denied', 'PostToolUse'),
    ).not.toThrow();
  });
});
