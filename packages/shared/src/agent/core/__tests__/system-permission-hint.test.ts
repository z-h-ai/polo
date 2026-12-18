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

  it('expands $HOME and ${HOME} spellings', () => {
    expect(
      buildSystemPermissionHint('Bash', { command: 'cat $HOME/Downloads/a.txt' }, 'Permission denied', DARWIN),
    ).toContain(`"${HOME}/Downloads/a.txt"`);
    expect(
      buildSystemPermissionHint('Bash', { command: 'cat "${HOME}/Downloads/a.txt"' }, 'Permission denied', DARWIN),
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
      buildSystemPermissionHint('Read', { file_path: `${HOME}/Downloads/x.txt` }, 'Operation Not Permitted', DARWIN),
    ).not.toBeNull();
  });

  it('excludes the startup volume but hits other /Volumes mounts', () => {
    expect(
      buildSystemPermissionHint('Bash', { command: 'ls "/Volumes/Macintosh HD/tmp"' }, 'Permission denied', DARWIN),
    ).toBeNull();
    expect(
      buildSystemPermissionHint('Bash', { command: 'ls /Volumes/backup/photos' }, 'Permission denied', DARWIN),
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

  it('object tool responses are stringified before the error scan', () => {
    const out = buildSystemPermissionHookOutput(
      'Read',
      { file_path: `${HOME}/Documents/x.txt` },
      { isError: true, message: 'EACCES: permission denied' },
      'PostToolUse',
      DARWIN,
    );
    expect(out?.hookSpecificOutput.additionalContext).toContain(`${HOME}/Documents/x.txt`);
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
});
