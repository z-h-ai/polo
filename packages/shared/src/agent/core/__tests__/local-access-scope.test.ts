/**
 * Tests for the Local File Access Scope Guard (POO-365).
 *
 * Table-driven cases for:
 * - 圈层 classification (own territory / personal folders / app data / other projects / allowed)
 * - blanket-scan detection (rule 02 / rule 03)
 * - bash variants: cd chains, redirects, wrappers, globs, $USER, startup volume (rule 04)
 * - easy-to-misjudge forms: echo, commit messages, heredoc bodies (LAS-23)
 * - the incident command itself
 * - file-tool and session-tool path keys across Pi / Claude naming (LAS-27)
 * - explicit designation (rule 01) and per-session folder memory (rule 08)
 * - fail-open behavior
 */
import { describe, it, expect } from 'bun:test';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  classifyBashCommand,
  classifyLocalToolCall,
  classifySinglePath,
  classifyScriptText,
  normalizeAccessPath,
  deriveLastCdTarget,
  collectToolPathValues,
  extractDesignatedPathTokens,
  DesignationStore,
  FolderMemory,
  LOCAL_ACCESS_GUIDANCE,
  LOCAL_PROJECT_FILES_ROOT,
  type LocalAccessScopeContext,
  type LocalAccessResult,
} from '../local-access-scope.ts';

const HOME = homedir();
const SESSION_DIR = join(HOME, '.polo-ai', 'sessions', 'sess-test');
const WORKSPACE_DIR = join(HOME, '.polo-ai', 'workspaces', 'ws-test');
const OWN_PROJECT_DIR = join(HOME, 'Polo', '项目文件', '花火空间', '花火知识库');

function baseContext(overrides: Partial<LocalAccessScopeContext> = {}): LocalAccessScopeContext {
  return {
    sessionDir: SESSION_DIR,
    workspaceDir: WORKSPACE_DIR,
    ...overrides,
  };
}

interface BashCase {
  name: string;
  command: string;
  ctx?: LocalAccessScopeContext;
  expected: 'allow' | 'block' | 'confirm';
  /** Folder display paths the confirm card must list (exact set). */
  folders?: string[];
  /** Substring the block reason must contain. */
  reasonIncludes?: string;
}

function runBashTable(cases: BashCase[]): void {
  for (const testCase of cases) {
    it(testCase.name, () => {
      const result = classifyBashCommand(testCase.command, testCase.ctx ?? baseContext());
      expect(result.action).toBe(testCase.expected);
      if (testCase.expected === 'confirm') {
        expect(result.folders ?? []).toEqual(testCase.folders ?? expect.anything());
        expect((result.folders ?? []).length).toBeGreaterThan(0);
      }
      if (testCase.expected === 'block') {
        expect(typeof result.reason).toBe('string');
        if (testCase.reasonIncludes) {
          expect(result.reason).toContain(testCase.reasonIncludes);
        }
      }
    });
  }
}

interface ToolCase {
  name: string;
  toolName: string;
  input: Record<string, unknown>;
  ctx?: LocalAccessScopeContext;
  expected: 'allow' | 'block' | 'confirm';
  folders?: string[];
  reasonIncludes?: string;
}

function runToolTable(cases: ToolCase[]): void {
  for (const testCase of cases) {
    it(testCase.name, () => {
      const result = classifyLocalToolCall(testCase.toolName, testCase.input, testCase.ctx ?? baseContext());
      expect(result.action).toBe(testCase.expected);
      if (testCase.expected === 'confirm' && testCase.folders) {
        expect(result.folders).toEqual(testCase.folders);
      }
      if (testCase.expected === 'block' && testCase.reasonIncludes) {
        expect(result.reason).toContain(testCase.reasonIncludes);
      }
    });
  }
}

// ============================================================
// 1. The incident command + LAS-02 blanket scans
// ============================================================

describe('incident command and blanket scans (rule 02)', () => {
  runBashTable([
    {
      name: 'blocks the original incident command verbatim',
      command: `find ${HOME} -iname "*主持与现场*" -not -path "*/node_modules/*"`,
      expected: 'block',
      reasonIncludes: 'Blocked by Polo: this command would search the whole home directory',
    },
    {
      name: 'blocks find ~ (LAS-02)',
      command: 'find ~ -iname "*x*"',
      expected: 'block',
      reasonIncludes: 'whole home directory',
    },
    {
      name: 'blocks grep -r rooted at home',
      command: 'grep -r pattern ~',
      expected: 'block',
    },
    {
      name: 'blocks rg rooted at home',
      command: 'rg pattern ~',
      expected: 'block',
    },
    {
      name: 'blocks fd rooted at home',
      command: 'fd pattern ~',
      expected: 'block',
    },
    {
      name: 'blocks ls -R ~',
      command: 'ls -R ~',
      expected: 'block',
    },
    {
      name: 'blocks tree ~',
      command: 'tree ~',
      expected: 'block',
    },
    {
      name: 'blocks du ~',
      command: 'du ~',
      expected: 'block',
    },
    {
      name: 'blocks find on home parent /Users',
      command: 'find /Users -maxdepth 1',
      expected: 'block',
    },
    {
      name: 'blocks find / (whole disk)',
      command: 'find / -name x',
      expected: 'block',
    },
    {
      name: 'blocks find on the Data-volume spelling of home',
      command: `find /System/Volumes/Data/Users/${HOME.split('/').pop()} -name x`,
      expected: 'block',
    },
    {
      name: 'blocks find ~/Library',
      command: 'find ~/Library -name x',
      expected: 'block',
    },
    {
      name: 'blocks find on the project files root',
      command: `find ${HOME}/Polo/项目文件 -name x`,
      ctx: baseContext({ projectLocalDir: OWN_PROJECT_DIR }),
      expected: 'block',
    },
    {
      name: 'blocks mdfind with -onlyin ~',
      command: 'mdfind -onlyin ~ 主持稿',
      expected: 'block',
    },
    {
      name: 'blocks bare mdfind (whole-machine index)',
      command: 'mdfind 主持稿',
      expected: 'block',
    },
  ]);
});

// ============================================================
// 2. Ordinary dev flows stay allowed (LAS-11)
// ============================================================

describe('ordinary dev flows stay allowed', () => {
  runBashTable([
    { name: 'build command with no paths', command: 'bun run build', expected: 'allow' },
    { name: 'npm test', command: 'npm test', expected: 'allow' },
    { name: 'ls ~/Library/Developer', command: 'ls ~/Library/Developer', expected: 'allow' },
    { name: 'cat ~/Library/Caches metadata', command: 'ls ~/Library/Caches', expected: 'allow' },
    { name: 'read a file under ~/project', command: 'cat ~/project/foo.md', expected: 'allow' },
    { name: 'list home without descending', command: 'ls ~', expected: 'allow' },
    { name: 'list home with flags', command: 'ls -la ~', expected: 'allow' },
    { name: 'relative read inside the session dir', command: 'cat package.json', expected: 'allow' },
    { name: 'read in ~/.polo-ai', command: 'cat ~/.polo-ai/sessions/sess-test/state.json', expected: 'allow' },
    {
      name: 'recursive search inside own project dir under ~/Polo/项目文件',
      command: `grep -r pattern ${OWN_PROJECT_DIR}`,
      ctx: baseContext({ projectLocalDir: OWN_PROJECT_DIR }),
      expected: 'allow',
    },
    {
      name: 'recursive search in a plain home subdirectory is not a blanket scan',
      command: `find ${HOME}/project -name x`,
      expected: 'allow',
    },
    { name: 'git log', command: 'git log --oneline -5', expected: 'allow' },
  ]);
});

// ============================================================
// 3. Personal folders: first touch confirms (LAS-03, rule 03)
// ============================================================

describe('personal folders confirm on first touch', () => {
  runBashTable([
    {
      name: 'find ~/Downloads',
      command: 'find ~/Downloads -name x',
      expected: 'confirm',
      folders: ['~/Downloads'],
    },
    {
      name: 'recursive search rooted at ~/Documents confirms',
      command: 'grep -r pattern ~/Documents',
      expected: 'confirm',
      folders: ['~/Documents'],
    },
    { name: 'ls ~/Desktop', command: 'ls ~/Desktop', expected: 'confirm', folders: ['~/Desktop'] },
    { name: 'home-level glob in a listing command', command: 'ls ~/*', expected: 'confirm' },
    {
      name: 'partial glob matching only Downloads',
      command: 'ls ~/Down*',
      expected: 'confirm',
      folders: ['~/Downloads'],
    },
    {
      name: 'mdfind -onlyin ~/Downloads',
      command: 'mdfind -onlyin ~/Downloads 主持稿',
      expected: 'confirm',
      folders: ['~/Downloads'],
    },
    {
      name: 'recursive copy sourced in a personal folder confirms',
      command: 'cp -r ~/Downloads/x.zip ~/tmp/',
      expected: 'confirm',
      folders: ['~/Downloads'],
    },
  ]);

  it('remembered folder no longer confirms (rule 08)', () => {
    const memory = new FolderMemory();
    memory.add('~/Downloads');
    const ctx = baseContext({ rememberedFolders: memory });
    const result = classifyBashCommand('find ~/Downloads -name x', ctx);
    expect(result.action).toBe('allow');
    // A different personal folder still confirms (LAS-05)
    const other = classifyBashCommand('ls ~/Desktop', ctx);
    expect(other.action).toBe('confirm');
    expect(other.folders).toEqual(['~/Desktop']);
  });

  it('remembered via plain array also works', () => {
    const result = classifyBashCommand('ls ~/Documents', baseContext({ rememberedFolders: ['~/Documents'] }));
    expect(result.action).toBe('allow');
  });
});

// ============================================================
// 4. App data & cloud containers: silent block (LAS-07)
// ============================================================

describe('app data and cloud containers block', () => {
  runBashTable([
    {
      name: 'find ~/Library/CloudStorage',
      command: 'find ~/Library/CloudStorage -name x',
      expected: 'block',
    },
    {
      name: 'ls inside a container',
      command: 'ls ~/Library/Containers/com.foo',
      expected: 'block',
      reasonIncludes: 'belongs to another app or a cloud drive container',
    },
    { name: 'ls Group Containers', command: 'ls "~/Library/Group Containers"', expected: 'block' },
    { name: 'find ~/Library/Mobile Documents', command: 'find "~/Library/Mobile Documents" -name x', expected: 'block' },
    { name: 'grep -r inside Mail', command: 'grep -r x ~/Library/Mail', expected: 'block' },
    {
      name: 'non-recursive access to Mail is still blocked',
      command: 'cat ~/Library/Mail/envelope',
      expected: 'block',
    },
    {
      name: 'find rooted at an app-data subtree is blanket-classified',
      command: 'find ~/Library/Containers/com.foo/Data -name x',
      expected: 'block',
    },
    { name: '~/Library itself only lists, and listing is allowed', command: 'ls ~/Library', expected: 'allow' },
  ]);

  it('explicit designation of a container path allows it (rule 01)', () => {
    const designations = new DesignationStore();
    designations.add('~/Library/Containers/com.foo');
    const result = classifyBashCommand('ls ~/Library/Containers/com.foo', baseContext({ designatedPaths: designations }));
    expect(result.action).toBe('allow');
  });
});

// ============================================================
// 5. Other spaces / projects under ~/Polo/项目文件 (LAS-21)
// ============================================================

describe('other spaces and projects', () => {
  const ctx = baseContext({ projectLocalDir: OWN_PROJECT_DIR });
  runBashTable([
    {
      name: 'reading another space is blocked',
      command: `cat ${HOME}/Polo/项目文件/其他空间/其他项目/notes.md`,
      ctx,
      expected: 'block',
      reasonIncludes: 'belongs to another space or project',
    },
    {
      name: 'listing the project files root is blocked',
      command: `ls ${HOME}/Polo/项目文件`,
      ctx,
      expected: 'block',
    },
    {
      name: 'reading the own project dir is allowed',
      command: `cat ${OWN_PROJECT_DIR}/readme.md`,
      ctx,
      expected: 'allow',
    },
    {
      name: 'project files root in a ~/ spelling is blocked too',
      command: `grep -r x '~/Polo/项目文件/其他空间/其他项目'`,
      ctx,
      expected: 'block',
    },
  ]);
});

// ============================================================
// 6. Variants: cd, redirects, wrappers, globs, $USER, volume (LAS-12/23/25)
// ============================================================

describe('command variants', () => {
  runBashTable([
    {
      name: 'cd into Documents then recursive grep',
      command: 'cd ~/Documents && grep -r x .',
      expected: 'confirm',
      folders: ['~/Documents'],
    },
    {
      name: 'redirect into Downloads',
      command: 'grep -r x . > ~/Downloads/out.txt',
      expected: 'confirm',
      folders: ['~/Downloads'],
    },
    {
      name: 'append redirect into Desktop',
      command: 'echo done >> ~/Desktop/log.txt',
      expected: 'confirm',
      folders: ['~/Desktop'],
    },
    {
      name: 'bash -c wrapping a home scan',
      command: 'bash -c "find ~ -name x"',
      expected: 'block',
    },
    {
      name: 'sh -c wrapping a home scan',
      command: `sh -c 'grep -r x ~'`,
      expected: 'block',
    },
    {
      name: 'sudo wrapping a home scan',
      command: 'sudo find ~ -name x',
      expected: 'block',
    },
    {
      name: 'xargs pipeline keeps the personal-folder confirm',
      command: 'ls ~/Desktop | xargs file',
      expected: 'confirm',
      folders: ['~/Desktop'],
    },
    {
      name: '$USER expands to the home owner',
      command: 'cat /Users/$USER/Documents/a.md',
      expected: 'confirm',
      folders: ['~/Documents'],
    },
    {
      name: '${USER} expands too',
      command: 'cat ${HOME}/../${USER}/Documents/a.md',
      expected: 'confirm',
      folders: ['~/Documents'],
    },
    {
      name: 'startup volume scan is blanket, not a personal-folder confirm',
      command: 'find "/Volumes/Macintosh HD" -iname x -not -path "*/node_modules/*"',
      ctx: baseContext({ startupVolumeName: 'Macintosh HD' }),
      expected: 'block',
      reasonIncludes: 'whole home directory',
    },
    {
      name: 'startup volume listing is allowed',
      command: 'ls "/Volumes/Macintosh HD"',
      ctx: baseContext({ startupVolumeName: 'Macintosh HD' }),
      expected: 'allow',
    },
    {
      name: 'removable volume is a personal folder',
      command: 'ls /Volumes/Backup',
      ctx: baseContext({ startupVolumeName: 'Macintosh HD' }),
      expected: 'confirm',
      folders: ['/Volumes/Backup'],
    },
    {
      name: 'removable volume recursive scan confirms (rule 03)',
      command: 'find /Volumes/Backup -name x',
      ctx: baseContext({ startupVolumeName: 'Macintosh HD' }),
      expected: 'confirm',
      folders: ['/Volumes/Backup'],
    },
    {
      name: 'recursive command with home-level glob blocks',
      command: 'find ~/* -name x',
      expected: 'block',
    },
    {
      name: 'recursive command with /Users/<user>/* glob blocks',
      command: `ls -R ${HOME}/*`,
      expected: 'block',
    },
    {
      name: '~/Library/* is always blocked, even non-recursive',
      command: 'ls ~/Library/*',
      expected: 'block',
    },
    {
      name: 'cp -r from under home blocks',
      command: 'cp -r ~/a ~/b',
      expected: 'block',
    },
    {
      name: 'rm -r under home blocks',
      command: 'rm -r ~/some/dir',
      expected: 'block',
    },
    {
      name: 'tar archiving home blocks',
      command: 'tar czf backup.tgz ~',
      expected: 'block',
    },
    {
      name: 'tar -f archiving a home subtree blocks',
      command: 'tar -cf backup.tgz ~/project',
      expected: 'block',
    },
    {
      name: 'zip -r from home blocks',
      command: 'zip -r out.zip ~/a',
      expected: 'block',
    },
    {
      name: 'ditto from home blocks',
      command: 'ditto ~/a ~/b',
      expected: 'block',
    },
    {
      name: 'rsync -a sourced in a personal folder confirms (rule 03 tier)',
      command: 'rsync -a ~/Downloads/ ~/backup/',
      expected: 'confirm',
      folders: ['~/Downloads'],
    },
    {
      name: 'rsync -a from a plain home subtree blocks',
      command: 'rsync -a ~/project/ ~/backup/',
      expected: 'block',
    },
    {
      name: 'cp -r inside the session dir stays allowed',
      command: 'cp -r build output',
      expected: 'allow',
    },
    {
      name: 'plain mv of a personal file confirms',
      command: 'mv ~/Documents/a.md ~/Documents/b.md',
      expected: 'confirm',
      folders: ['~/Documents'],
    },
    {
      name: 'ls /Volumes lists mount names and is allowed',
      command: 'ls /Volumes',
      expected: 'allow',
    },
  ]);

  it('LAS-25: session cd ~ then find . is a home blanket scan', () => {
    const ctx = baseContext({ lastCdTarget: '~' });
    const result = classifyBashCommand('find . -name x', ctx);
    expect(result.action).toBe('block');
    expect(result.reason).toContain('whole home directory');
  });

  it('LAS-25 variant: cd ~ earlier in the same command', () => {
    const result = classifyBashCommand('cd ~ && find . -name x', baseContext());
    expect(result.action).toBe('block');
  });

  it('strictest result when relative path resolves against two bases', () => {
    // sessionDir is own territory, last cd is Downloads → strictest = confirm.
    const result = classifyBashCommand('grep x ./notes.txt', baseContext({ lastCdTarget: '~/Downloads' }));
    expect(result.action).toBe('confirm');
    expect(result.folders).toEqual(['~/Downloads']);
  });

  it('deriveLastCdTarget resolves the cd for the session to remember', () => {
    expect(deriveLastCdTarget('cd ~/Documents', baseContext())).toBe(join(HOME, 'Documents'));
    expect(deriveLastCdTarget('cd /tmp && ls', baseContext())).toBe('/tmp');
    expect(deriveLastCdTarget('cd', baseContext())).toBe(HOME);
    expect(deriveLastCdTarget('ls ~/Downloads', baseContext())).toBeUndefined();
    expect(deriveLastCdTarget('cd ~/Documents && cd ..', baseContext())).toBe(HOME);
  });
});

// ============================================================
// 7. Easy-to-misjudge forms must NOT trigger (LAS-23)
// ============================================================

describe('easy-to-misjudge forms stay silent', () => {
  runBashTable([
    { name: 'echo of an app-data path', command: 'echo ~/Library/Containers', expected: 'allow' },
    { name: 'printf of a personal path', command: 'printf ~/Documents/secret', expected: 'allow' },
    {
      name: 'commit message containing a path',
      command: 'git commit -m "~/Documents/x"',
      expected: 'allow',
    },
    {
      name: 'commit message in long form',
      command: 'git commit --message="see ~/Downloads/report.pdf"',
      expected: 'allow',
    },
    {
      name: 'heredoc body containing an app-data path',
      command: 'cat <<EOF\n~/Library/Containers\nEOF\necho done',
      expected: 'allow',
    },
    {
      name: 'heredoc body skipped but the command after EOF still analyzed',
      command: 'cat <<EOF\n~/Library/Containers\nEOF\nls ~/Downloads',
      expected: 'confirm',
      folders: ['~/Downloads'],
    },
    {
      name: 'herestring body is stdin text, not a file read',
      command: 'tr a-z A-Z <<< ~/Documents/secret.txt',
      expected: 'allow',
    },
    {
      name: 'find predicate globs are not traversal roots',
      command: 'find ~/project -name "*.ts" -not -path "*/node_modules/*"',
      expected: 'allow',
    },
  ]);
});

// ============================================================
// 8. Tool calls: file tools and session tools (LAS-19/27)
// ============================================================

describe('file tool path keys (Pi and Claude naming)', () => {
  runToolTable([
    {
      name: 'Pi-style Read with path',
      toolName: 'Read',
      input: { path: '~/Documents/a.md' },
      expected: 'confirm',
      folders: ['~/Documents'],
    },
    {
      name: 'Claude-style Read with file_path',
      toolName: 'Read',
      input: { file_path: '~/Documents/a.md' },
      expected: 'confirm',
      folders: ['~/Documents'],
    },
    {
      name: 'Write with file_path into Mail blocks',
      toolName: 'Write',
      input: { file_path: '~/Library/Mail/x.emlx' },
      expected: 'block',
    },
    {
      name: 'Ls with path',
      toolName: 'Ls',
      input: { path: '~/Desktop' },
      expected: 'confirm',
      folders: ['~/Desktop'],
    },
    {
      name: 'Grep with path',
      toolName: 'Grep',
      input: { path: '~/Downloads' },
      expected: 'confirm',
      folders: ['~/Downloads'],
    },
    {
      name: 'Find with path',
      toolName: 'Find',
      input: { path: '~/Downloads' },
      expected: 'confirm',
      folders: ['~/Downloads'],
    },
    {
      name: 'Glob with path',
      toolName: 'Glob',
      input: { path: '~/Downloads' },
      expected: 'confirm',
      folders: ['~/Downloads'],
    },
    {
      name: 'Edit inside the session dir is allowed',
      toolName: 'Edit',
      input: { file_path: join(SESSION_DIR, 'note.md') },
      expected: 'allow',
    },
    {
      name: 'Read of ~/project is allowed',
      toolName: 'Read',
      input: { file_path: '~/project/foo.md' },
      expected: 'allow',
    },
  ]);
});

describe('path-carrying session tools', () => {
  runToolTable([
    {
      name: 'browser upload from Documents',
      toolName: 'browser_tool',
      input: { action: 'upload @e3 ~/Documents/稿.pdf' },
      expected: 'confirm',
      folders: ['~/Documents'],
    },
    {
      name: 'call_llm attachment on Desktop',
      toolName: 'mcp__session__call_llm',
      input: { prompt: 'summarize', attachments: ['~/Desktop/report.pdf'] },
      expected: 'confirm',
      folders: ['~/Desktop'],
    },
    {
      name: 'spawn_session workingDirectory Downloads',
      toolName: 'spawn_session',
      input: { workingDirectory: '~/Downloads' },
      expected: 'confirm',
      folders: ['~/Downloads'],
    },
    {
      name: 'spawn_session workingDirectory ~ (home listing level) is allowed',
      toolName: 'spawn_session',
      input: { workingDirectory: '~' },
      expected: 'allow',
    },
    {
      name: 'spawn_session attachment paths are classified',
      toolName: 'mcp__session__spawn_session',
      input: { attachments: [{ path: '~/Library/CloudStorage/Drive/file' }] },
      expected: 'block',
    },
    {
      name: 'send_agent_message attachment',
      toolName: 'send_agent_message',
      input: { sessionId: 's2', message: 'hi', attachments: [{ path: '~/Downloads/x.zip' }] },
      expected: 'confirm',
      folders: ['~/Downloads'],
    },
    {
      name: 'install_project_skill sourcePath',
      toolName: 'install_project_skill',
      input: { sourcePath: '~/Downloads/skill.zip' },
      expected: 'confirm',
      folders: ['~/Downloads'],
    },
    {
      name: 'inspect_project_skill sourcePath in a container blocks',
      toolName: 'inspect_project_skill',
      input: { sourcePath: '~/Library/Containers/com.app/skill' },
      expected: 'block',
    },
  ]);

  it('multi-path call takes the strictest action and lists all folders', () => {
    const result = classifyLocalToolCall(
      'spawn_session',
      {
        workingDirectory: '~/Desktop',
        attachments: [{ path: '~/Documents/a.md' }, { path: `${HOME}/project/ok.md` }],
      },
      baseContext()
    );
    expect(result.action).toBe('confirm');
    expect([...(result.folders ?? [])].sort()).toEqual(['~/Desktop', '~/Documents'].sort());
  });

  it('block dominates confirm across multiple paths', () => {
    const result = classifyBashCommand(`cat ~/Library/Mail/x ~/Downloads/y`, baseContext());
    expect(result.action).toBe('block');
    expect(result.reason).toContain('another app or a cloud drive container');
  });

  it('blanket dominates everything', () => {
    const result = classifyBashCommand('find ~/Library/CloudStorage ~/Desktop', baseContext());
    expect(result.action).toBe('block');
    expect(result.reason).toBe(LOCAL_ACCESS_GUIDANCE.blanketScan);
  });
});

// ============================================================
// 9. Explicit designation (rule 01 / LAS-06)
// ============================================================

describe('explicit designation', () => {
  it('designated personal folder no longer confirms', () => {
    const designations = new DesignationStore();
    designations.add('~/Documents');
    const result = classifyBashCommand('find ~/Documents -name x', baseContext({ designatedPaths: designations }));
    expect(result.action).toBe('allow');
  });

  it('designation of a parent covers children', () => {
    const designations = new DesignationStore();
    designations.add(`${HOME}/Desktop/资料`);
    const result = classifySinglePath(`${HOME}/Desktop/资料/sub/file.md`, baseContext({ designatedPaths: designations }));
    expect(result.action).toBe('allow');
  });

  it('working directory counts as designation', () => {
    const ctx = baseContext({ workingDirectory: `${HOME}/Documents` });
    const result = classifyLocalToolCall('Read', { path: '~/Documents/a.md' }, ctx);
    expect(result.action).toBe('allow');
  });

  it('attachment location counts as own territory', () => {
    const ctx = baseContext({ attachmentPaths: [`${HOME}/Desktop/附件`] });
    const result = classifySinglePath(`${HOME}/Desktop/附件/file.md`, ctx);
    expect(result.action).toBe('allow');
  });

  it('plain array designation works', () => {
    const result = classifyBashCommand('ls ~/Downloads', baseContext({ designatedPaths: ['~/Downloads'] }));
    expect(result.action).toBe('allow');
  });
});

// ============================================================
// 9b. extractDesignatedPathTokens (rule 01 / POO-412)
// ============================================================

describe('extractDesignatedPathTokens', () => {
  const HOME_PARENT = dirname(HOME);

  it('never designates the home directory itself or its ancestors (POO-412)', () => {
    for (const spelling of ['~', '~/', '$HOME', '${HOME}', HOME, HOME_PARENT, '/']) {
      expect(extractDesignatedPathTokens(spelling)).toEqual([]);
    }
  });

  it('never designates home spellings embedded in a sentence (POO-412)', () => {
    const sentences = [
      'shell 里 cd ~ 是什么意思？',
      'cd ~/ 然后看看',
      'cd $HOME 然后看看',
      'cd ${HOME} 然后看看',
      `我的主目录是 ${HOME} 请注意`,
      `从 ${HOME_PARENT} 往下找`,
      '从 / 开始找',
    ];
    for (const sentence of sentences) {
      expect(extractDesignatedPathTokens(sentence)).toEqual([]);
    }
  });

  it('still designates concrete paths under home (POO-412 regression guard)', () => {
    expect(extractDesignatedPathTokens('~/Documents/a.pdf')).toEqual([join(HOME, 'Documents', 'a.pdf')]);
    expect(extractDesignatedPathTokens(`${HOME}/project/x`)).toEqual([join(HOME, 'project', 'x')]);
  });

  it('recognizes an absolute path glued to fullwidth punctuation without a space (POO-412)', () => {
    const glued = `读一下这个文件，原样告诉我内容：${HOME}/Desktop/NFC-桌面探针.txt`;
    expect(extractDesignatedPathTokens(glued)).toEqual([join(HOME, 'Desktop', 'NFC-桌面探针.txt')]);
  });

  it('recognizes tilde paths glued to CJK characters and brackets (POO-412)', () => {
    expect(extractDesignatedPathTokens('帮我看~/Downloads/a.pdf')).toEqual([join(HOME, 'Downloads', 'a.pdf')]);
    expect(extractDesignatedPathTokens('路径是~/Documents/a.pdf。')).toEqual([join(HOME, 'Documents', 'a.pdf')]);
    expect(extractDesignatedPathTokens('（~/Downloads/x.pdf）')).toEqual([join(HOME, 'Downloads', 'x.pdf')]);
  });

  it('does not designate URLs — no boundary at ASCII colon or between ASCII letters and /', () => {
    expect(extractDesignatedPathTokens('看 https://example.com/a/b 和 http://x.y/z')).toEqual([]);
  });

  it('does not designate file:/ spellings — known limitation: ASCII colon is never a boundary', () => {
    expect(extractDesignatedPathTokens('file:/Users/x/y')).toEqual([]);
  });

  it('keeps order and deduplicates across a mixed message', () => {
    const text = `先看 ~/Downloads/a.pdf 再看 ${HOME}/Documents/b.md 最后 ~/Downloads/a.pdf`;
    expect(extractDesignatedPathTokens(text)).toEqual([
      join(HOME, 'Downloads', 'a.pdf'),
      join(HOME, 'Documents', 'b.md'),
    ]);
  });

  it('POO-412 R1: never cuts inner candidates out of a path-shaped token (volume-prefixed home spellings)', () => {
    const user = basename(HOME);
    const texts = [
      `/Volumes/备份盘/Users/${user}/Desktop`,
      `/Volumes/Backup(1)/Users/${user}/Documents`,
      `/Volumes/备份盘/Users/${user}/Library/Containers/com.apple.mail/Data/x`,
    ];
    const forbiddenPrefixes = [join(HOME, 'Desktop'), join(HOME, 'Documents'), join(HOME, 'Library')];
    for (const text of texts) {
      const out = extractDesignatedPathTokens(text);
      // The pasted path itself still designates (as a whole).
      expect(out).toContain(normalizeAccessPath(text));
      // …but no inner candidate may re-designate the home-territory suffix.
      for (const entry of out) {
        for (const prefix of forbiddenPrefixes) {
          expect(entry.startsWith(prefix)).toBe(false);
        }
      }
    }
  });

  it('POO-412 R1: natural-language slashes and URL tails produce no root-level junk', () => {
    expect(extractDesignatedPathTokens('是/否')).toEqual([]);
    expect(extractDesignatedPathTokens('和/或')).toEqual([]);
    expect(extractDesignatedPathTokens('看看这个/那个')).toEqual([]);
    expect(extractDesignatedPathTokens('~/Documents/[2024]/a.pdf')).toEqual([
      normalizeAccessPath('~/Documents/[2024]/a.pdf'),
    ]);
    expect(extractDesignatedPathTokens('https://en.wikipedia.org/wiki/Foo_(bar)/baz')).toEqual([]);
  });

  it('POO-412 R4: two paths glued with fullwidth punctuation and no space both designate', () => {
    // The fullwidth mark is a RUN boundary now: the first run yields the
    // inert whole candidate plus its clean prefix, then scanning resumes
    // after `，` / `、` and the second spelling designates on its own
    // (the R3 pre-split model could only ever recover the first path).
    expect(extractDesignatedPathTokens('~/Desktop，~/Documents')).toEqual([
      normalizeAccessPath('~/Desktop，~/Documents'),
      normalizeAccessPath('~/Desktop'),
      normalizeAccessPath('~/Documents'),
    ]);
    expect(extractDesignatedPathTokens('~/Desktop、~/Documents')).toEqual([
      normalizeAccessPath('~/Desktop、~/Documents'),
      normalizeAccessPath('~/Desktop'),
      normalizeAccessPath('~/Documents'),
    ]);
    // With a space both paths designate as usual (unchanged).
    expect(extractDesignatedPathTokens('~/Desktop， ~/Documents')).toEqual([
      normalizeAccessPath('~/Desktop'),
      normalizeAccessPath('~/Documents'),
    ]);
  });

  it('POO-412 R1: a path right-glued to CJK registers the clean path alongside the whole-tail candidate', () => {
    const out = extractDesignatedPathTokens('先看~/Documents/a.pdf再看~/Desktop/NFC-桌面探针.txt最后结束');
    expect(out).toContain(normalizeAccessPath('~/Documents/a.pdf'));
    expect(out).toContain(normalizeAccessPath('~/Desktop/NFC-桌面探针.txt'));
  });

  it('POO-412 R2: paired curly quotes, angle quotes and backticks strip cleanly', () => {
    expect(extractDesignatedPathTokens('“~/Documents”')).toEqual([normalizeAccessPath('~/Documents')]);
    expect(extractDesignatedPathTokens('‘~/Documents’')).toEqual([normalizeAccessPath('~/Documents')]);
    expect(extractDesignatedPathTokens('〈~/Documents〉')).toEqual([normalizeAccessPath('~/Documents')]);
    expect(extractDesignatedPathTokens('`~/Desktop/a.pdf`')).toEqual([normalizeAccessPath('~/Desktop/a.pdf')]);
    // A lone CLOSING curly quote rides on the path and must be stripped too.
    expect(extractDesignatedPathTokens('~/Documents”')).toEqual([normalizeAccessPath('~/Documents')]);
  });

  it('POO-412 R2: closing punctuation after a fullwidth colon does not ride onto the path', () => {
    expect(extractDesignatedPathTokens('“内容：~/Desktop/a.txt”')).toEqual([normalizeAccessPath('~/Desktop/a.txt')]);
  });

  it('POO-412 R1: a 50k-char CJK token without paths returns no designations (no candidate explosion)', () => {
    const big = '帮我看一下这个流程到底应该怎么处理'.repeat(3000);
    expect(big).not.toMatch(/\s|[/~$%A-Za-z0-9]/);
    expect(extractDesignatedPathTokens(big)).toEqual([]);
  });

  it('POO-412 O3: Windows drive roots are never designated (lexical check, even on macOS)', () => {
    expect(extractDesignatedPathTokens('C:/')).toEqual([]);
    expect(extractDesignatedPathTokens('C:\\')).toEqual([]);
    expect(extractDesignatedPathTokens('C:')).toEqual([]);
  });

  it('POO-412 R3: fullwidth punctuation inside a pasted path keeps the whole path — never the parent folder', () => {
    // A token that BEGINS with a path spelling is one path: fullwidth
    // brackets are filename characters, so the pre-fix behavior of splitting
    // at `【` re-designated the parent folder (`~/Desktop`) — fail-open.
    const texts = [
      '~/Desktop/【紧急】报告.pdf',
      '~/Documents/【重要】资料.pdf',
      '~/Downloads/（1）安装包.dmg',
      '~/Desktop/「会议纪要」.docx',
      '~/Desktop/（临时）截图.png',
    ];
    for (const text of texts) {
      // Exact equality: the named file itself is the ONLY designation.
      expect(extractDesignatedPathTokens(text)).toEqual([normalizeAccessPath(text)]);
    }
  });

  it('POO-412 R3: volume spellings with fullwidth punctuation designate only the pasted path', () => {
    const texts = [
      `/Volumes/备份（1）${HOME}/Desktop`,
      `/Volumes/备份（旧）${HOME}/Library/Containers/com.apple.mail/Data/x`,
      `/Volumes/移动硬盘：备份${HOME}/Documents`,
    ];
    for (const text of texts) {
      // Pre-fix behavior re-designated the startup-volume suffix
      // (`${HOME}/Desktop`, `${HOME}/Library/...`) out of these spellings.
      expect(extractDesignatedPathTokens(text)).toEqual([normalizeAccessPath(text)]);
    }
  });

  it('POO-412 R3: bracketed filenames still designate the whole pasted path (no fail-closed regression)', () => {
    expect(extractDesignatedPathTokens('~/Desktop/报告（终稿）.pdf')).toEqual([
      normalizeAccessPath('~/Desktop/报告（终稿）.pdf'),
    ]);
    expect(extractDesignatedPathTokens('帮我总结 ~/Documents/合同（已签）.pdf 的要点')).toEqual([
      normalizeAccessPath('~/Documents/合同（已签）.pdf'),
    ]);
    expect(extractDesignatedPathTokens('~/Documents/项目（一期）/计划.docx')).toEqual([
      normalizeAccessPath('~/Documents/项目（一期）/计划.docx'),
    ]);
    // `版` follows the ASCII digit `3` but is followed by `.`, so it stays
    // part of the name instead of being cut as right-glued prose.
    expect(extractDesignatedPathTokens('~/Desktop/会议纪要：第3版.docx')).toEqual([
      normalizeAccessPath('~/Desktop/会议纪要：第3版.docx'),
    ]);
  });

  it('POO-412 R3: an ASCII+CJK glued segment name is part of the path — no truncated prefix', () => {
    const texts = [
      '~/Desktop旧/a.pdf',
      '~/Library缓存/x',
      '~/Documents归档/x.pdf',
      `/Volumes/Backup盘${HOME}/Documents`,
    ];
    for (const text of texts) {
      // The CJK run is followed by `/`, so it continues the NAME: cutting a
      // clean prefix here re-designated the personal folder (`~/Desktop`,
      // `~/Library`, `~/Documents`) or another volume — fail-open.
      expect(extractDesignatedPathTokens(text)).toEqual([normalizeAccessPath(text)]);
    }
    // Same rule for a CJK-glued token: the interior start yields the whole
    // remaining spelling with NO truncated prefix (expected value written
    // from the tilde form — the glued token itself does not start with `~`).
    expect(extractDesignatedPathTokens('帮我看~/Desktop旧/a.pdf')).toEqual([
      normalizeAccessPath('~/Desktop旧/a.pdf'),
    ]);
    // Prose right-glued AFTER the whole path still yields the clean prefix.
    expect(extractDesignatedPathTokens('~/Downloads/a.pdf的内容')).toEqual([
      normalizeAccessPath('~/Downloads/a.pdf的内容'),
      normalizeAccessPath('~/Downloads/a.pdf'),
    ]);
    // Same for a CJK-glued token whose name segment keeps the glued CJK
    // (`归档` is followed by `/`): only the trailing prose (`发我`) is inert
    // weight on the whole candidate.
    expect(extractDesignatedPathTokens('把~/Documents归档/x.pdf发我')).toEqual([
      normalizeAccessPath('~/Documents归档/x.pdf发我'),
      normalizeAccessPath('~/Documents归档/x.pdf'),
    ]);
  });

  it('POO-412 R3: glued-prose and quote regressions keep their exact designations', () => {
    expect(extractDesignatedPathTokens('帮我看~/Downloads/a.pdf')).toEqual([normalizeAccessPath('~/Downloads/a.pdf')]);
    expect(extractDesignatedPathTokens('内容：~/Desktop/NFC-桌面探针.txt')).toEqual([
      normalizeAccessPath('~/Desktop/NFC-桌面探针.txt'),
    ]);
    expect(extractDesignatedPathTokens('“~/Documents”')).toEqual([normalizeAccessPath('~/Documents')]);
    // Two clean paths plus the two inert whole-tail candidates, in order.
    expect(extractDesignatedPathTokens('先看~/Documents/a.pdf再看~/Desktop/NFC-桌面探针.txt最后结束')).toEqual([
      normalizeAccessPath('~/Documents/a.pdf再看~/Desktop/NFC-桌面探针.txt最后结束'),
      normalizeAccessPath('~/Documents/a.pdf'),
      normalizeAccessPath('~/Desktop/NFC-桌面探针.txt最后结束'),
      normalizeAccessPath('~/Desktop/NFC-桌面探针.txt'),
    ]);
    expect(extractDesignatedPathTokens('~/a[1].pdf')).toEqual([normalizeAccessPath('~/a[1].pdf')]);
    // Two spellings glued with `，` plus trailing prose: the first run ends
    // at the clause mark, scanning resumes after it, and the second
    // spelling designates through its own clean prefix (its whole candidate
    // carries the inert `比较一下` tail).
    expect(extractDesignatedPathTokens('把~/Desktop/a.txt，~/Documents/b.txt比较一下')).toEqual([
      normalizeAccessPath('~/Desktop/a.txt，~/Documents/b.txt比较一下'),
      normalizeAccessPath('~/Desktop/a.txt'),
      normalizeAccessPath('~/Documents/b.txt比较一下'),
      normalizeAccessPath('~/Documents/b.txt'),
    ]);
  });

  it('POO-412 R3: home roots and their ancestors still designate nothing', () => {
    const user = basename(HOME);
    const spellings = [
      '~',
      '~/',
      '$HOME',
      '${HOME}',
      HOME,
      HOME_PARENT,
      '/',
      '~/..',
      `~/../${user}`,
      `主目录是：${HOME}`,
      '(~/)',
      'shell 里 cd ~ 是什么意思？',
      'cd ${HOME} 然后看看',
      '~/Desktop/../..',
    ];
    for (const spelling of spellings) {
      expect(extractDesignatedPathTokens(spelling)).toEqual([]);
    }
  });

  it('POO-412 R4: a parent-walk spelling registers only the resolved residual file, never a home ancestor', () => {
    // `~/Desktop/../)x` — the run ends at the unmatched `)`. The whole
    // candidate normalizes to a concrete junk path UNDER home
    // (`<HOME>/)x`), while the clean prefix (`~/Desktop/../` — the home
    // root itself) is rejected by the home-ancestor filter. A junk
    // under-home file is not a protected folder; the invariant that matters
    // is that no home root, ancestor or personal folder comes out.
    expect(normalizeAccessPath('~/Desktop/../)x')).toBe(join(HOME, ')x'));
    expect(extractDesignatedPathTokens('~/Desktop/../)x')).toEqual([normalizeAccessPath('~/Desktop/../)x')]);
  });

  it('POO-412 R3: a bracketed spelling directly under home designates only itself, never a folder', () => {
    // R1 fullwidth pre-splitting used to DESTROY these spellings (returning
    // []); under the R3 fix a token beginning with a path spelling
    // designates WHOLE. Both results are specific paths under home — never
    // a personal folder or a home root — so the direction stays fail-closed.
    expect(extractDesignatedPathTokens('~/【备份】x')).toEqual([normalizeAccessPath('~/【备份】x')]);
    // The trailing `】` rides on the token and is stripped by register.
    expect(extractDesignatedPathTokens(`${HOME}/【x】`)).toEqual([`${HOME}/【x`]);
  });

  // ============================================================
  // POO-412 R4: one path run at a time
  // ============================================================

  it('POO-412 R4: a CJK-prefixed volume spelling never spawns the home-territory twin path', () => {
    const user = basename(HOME);
    const twinSuspects: Array<[string, string]> = [
      [`帮我看/Volumes/备份盘${HOME}/Desktop`, `/Volumes/备份盘${HOME}/Desktop`],
      [`帮我看/Volumes/备份（1）${HOME}/Desktop`, `/Volumes/备份（1）${HOME}/Desktop`],
      [`帮我看/Volumes/移动硬盘：备份${HOME}/Documents`, `/Volumes/移动硬盘：备份${HOME}/Documents`],
      [`帮我看/Volumes/Backup盘/Users/${user}/Documents`, `/Volumes/Backup盘/Users/${user}/Documents`],
      [`帮我看/Volumes/Backup(1)${HOME}/Documents`, `/Volumes/Backup(1)${HOME}/Documents`],
      [
        '文件在/Volumes/备份（旧）/Library/Containers/com.apple.mail/Data/x',
        '/Volumes/备份（旧）/Library/Containers/com.apple.mail/Data/x',
      ],
      [`帮我比较/Volumes/备份盘${HOME}/Desktop和${HOME}/Desktop`, `/Volumes/备份盘${HOME}/Desktop和${HOME}/Desktop`],
    ];
    for (const [message, spelling] of twinSuspects) {
      // Exact equality: the pasted spelling itself (one run), NOTHING else.
      // The R3 pre-split model re-designated the home-territory tail
      // (`${HOME}/Desktop`, `${HOME}/Documents`, `/Library/Containers/…`)
      // as a second path out of these spellings — fail-open.
      expect(extractDesignatedPathTokens(message)).toEqual([normalizeAccessPath(spelling)]);
    }
    // The `和` conjunction glued to a following `/` is NAME continuation:
    // both spellings stay ONE inert run and neither designates.
    const bothSpellings = extractDesignatedPathTokens(`帮我比较/Volumes/备份盘${HOME}/Desktop和${HOME}/Desktop`);
    expect(bothSpellings).not.toContain(normalizeAccessPath(`${HOME}/Desktop`));
    // Fullwidth clause punctuation DOES end the run: the message tail rides
    // on the inert whole candidate, the volume path designates via its
    // clean prefix — and the home-territory tail must not come back.
    expect(extractDesignatedPathTokens(`帮我看/Volumes/Backup(1)${HOME}/Desktop，谢谢`)).toEqual([
      normalizeAccessPath(`/Volumes/Backup(1)${HOME}/Desktop，谢谢`),
      normalizeAccessPath(`/Volumes/Backup(1)${HOME}/Desktop`),
    ]);
  });

  it('POO-412 R4: a CJK-glued filename with fullwidth punctuation designates the FILE', () => {
    // The glued CJK prefix starts the scan mid-token; the run extends
    // across the fullwidth marks to the end of the spelling. The R3
    // severed-guard behavior of returning [] here is gone (fail-closed
    // fixed), and the parent folder is still never designated.
    expect(extractDesignatedPathTokens('帮我看~/Desktop/【紧急】报告.pdf')).toEqual([
      normalizeAccessPath('~/Desktop/【紧急】报告.pdf'),
    ]);
    expect(extractDesignatedPathTokens('帮我看~/Desktop/「会议纪要」.docx')).toEqual([
      normalizeAccessPath('~/Desktop/「会议纪要」.docx'),
    ]);
    expect(extractDesignatedPathTokens('帮我看~/Desktop/（临时）截图.png')).toEqual([
      normalizeAccessPath('~/Desktop/（临时）截图.png'),
    ]);
    expect(extractDesignatedPathTokens('帮我看~/Downloads/（1）安装包.dmg')).toEqual([
      normalizeAccessPath('~/Downloads/（1）安装包.dmg'),
    ]);
    // The `：` inside the filename follows a digit and is followed by a
    // name character — it stays part of the name, no truncation.
    expect(extractDesignatedPathTokens('帮我看~/Desktop/会议纪要：第3版.docx')).toEqual([
      normalizeAccessPath('~/Desktop/会议纪要：第3版.docx'),
    ]);
    // Prose glued after the spelling rides on the inert whole candidate;
    // the clean prefix is the file itself.
    expect(extractDesignatedPathTokens('把~/Desktop/【紧急】报告.pdf发给我，谢谢')).toEqual([
      normalizeAccessPath('~/Desktop/【紧急】报告.pdf发给我，谢谢'),
      normalizeAccessPath('~/Desktop/【紧急】报告.pdf'),
    ]);
  });

  it('POO-412 R4: brackets and quotes around or inside spellings stay one run', () => {
    // Matched ASCII brackets are filename characters; the closing bracket
    // that ends outer prose terminates the run before it. Each start
    // consumes its run before the next begins, so paired spellings both
    // designate and no parent folder leaks out.
    expect(extractDesignatedPathTokens('(~/Desktop/a.txt)(~/Documents/b.txt)')).toEqual([
      normalizeAccessPath('~/Desktop/a.txt)(~/Documents/b.txt'),
      normalizeAccessPath('~/Desktop/a.txt'),
      normalizeAccessPath('~/Documents/b.txt'),
    ]);
    expect(extractDesignatedPathTokens('帮我看(~/Desktop/a.txt)和(~/Documents/b.txt)')).toEqual([
      normalizeAccessPath('~/Desktop/a.txt)和(~/Documents/b.txt'),
      normalizeAccessPath('~/Desktop/a.txt'),
      normalizeAccessPath('~/Documents/b.txt'),
    ]);
    expect(extractDesignatedPathTokens('把文件(~/Desktop/a.txt)发我')).toEqual([
      normalizeAccessPath('~/Desktop/a.txt)发我'),
      normalizeAccessPath('~/Desktop/a.txt'),
    ]);
    expect(extractDesignatedPathTokens('他说"~/Desktop/a.txt"然后看~/Documents/b.txt')).toEqual([
      normalizeAccessPath('~/Desktop/a.txt"然后看~/Documents/b.txt'),
      normalizeAccessPath('~/Desktop/a.txt'),
      normalizeAccessPath('~/Documents/b.txt'),
    ]);
    expect(extractDesignatedPathTokens('`~/Desktop/a.pdf`和`~/Documents/b.pdf`')).toEqual([
      normalizeAccessPath('~/Desktop/a.pdf`和`~/Documents/b.pdf'),
      normalizeAccessPath('~/Desktop/a.pdf'),
      normalizeAccessPath('~/Documents/b.pdf'),
    ]);
    expect(extractDesignatedPathTokens('看~/Documents/[2024]/a.pdf')).toEqual([
      normalizeAccessPath('~/Documents/[2024]/a.pdf'),
    ]);
    expect(extractDesignatedPathTokens('看~/Desktop/a(1)/b.pdf')).toEqual([
      normalizeAccessPath('~/Desktop/a(1)/b.pdf'),
    ]);
  });

  it('POO-412 R4: URL tails and prose fragments designate nothing (regression guard)', () => {
    expect(extractDesignatedPathTokens('<path>/x')).toEqual([]);
    expect(extractDesignatedPathTokens('参见https://example.com/a/b和http://x.y/z')).toEqual([]);
    expect(extractDesignatedPathTokens('(bar)/baz')).toEqual([]);
    expect(extractDesignatedPathTokens('foo(bar)')).toEqual([]);
  });

  it('POO-412 R3: pathological repeated prose tokens produce no designations (bounded work)', () => {
    // No timing assertions (they would be flaky); the bounded-slice work is
    // reported in the fix notes. These inputs took seconds before the window.
    expect(extractDesignatedPathTokens('是/否'.repeat(8000))).toEqual([]);
    expect(extractDesignatedPathTokens('新增/修改'.repeat(8000))).toEqual([]);
    // R4: the resume pointer skips past each consumed run, so this pattern
    // yields at most a handful of candidates (585 under the R3 model).
    expect(extractDesignatedPathTokens('第1项/X说明'.repeat(4200)).length).toBeLessThanOrEqual(5);
    // R5: `a` after `)` starts a run that consumes the whole window, so the
    // whole token is ONE inert slice and nothing designates.
    expect(extractDesignatedPathTokens('a否)'.repeat(16666))).toEqual([]);
  });

  // ============================================================
  // POO-412 R5: a run ends at PROSE, not inside the name
  // ============================================================

  it('POO-412 R5: prose glued after a completed extension ends the run at the real file', () => {
    // The clean REAL path must be registered, and no entry may be the old
    // mis-cut that carried a partial prose tail (`…重点看第1`). The whole
    // run stays as the inert first candidate (its filters reject nothing
    // here), the clean prefix is the file itself.
    const cases: Array<[string, string]> = [
      ['读一下~/Desktop/a.pdf的内容，重点看第1章', '~/Desktop/a.pdf'],
      ['帮我看下~/Downloads/报表.xlsx里2024年的数据', '~/Downloads/报表.xlsx'],
      ['打开~/Desktop/a.pdf第3页', '~/Desktop/a.pdf'],
      ['读~/Documents/说明.md的第2节', '~/Documents/说明.md'],
      ['请看~/Desktop/a.pdf然后用grep搜索关键字', '~/Desktop/a.pdf'],
      ['~/Desktop/a.pdf然后告诉我新增/修改了哪些', '~/Desktop/a.pdf'],
    ];
    for (const [message, path] of cases) {
      const out = extractDesignatedPathTokens(message);
      // Exact equality: the inert whole run (everything from the spelling
      // on) plus the clean file — nothing mis-cut in between.
      expect(out).toEqual([
        normalizeAccessPath(message.slice(message.indexOf('~/'))),
        normalizeAccessPath(path),
      ]);
    }
  });

  it('POO-412 R5: an earlier 中文/中文 fragment cannot swallow a later real path', () => {
    // The junk inert candidate (from the `/` inside natural language) is
    // still registered — it is inert weight — but the REAL path named later
    // in the same token must come out as its own clean candidate.
    const cases: Array<[string, string]> = [
      ['帮我看看这个是/否符合要求，文件在~/Desktop/a.pdf', '~/Desktop/a.pdf'],
      ['线上/线下对比，数据在~/Downloads/报表.xlsx', '~/Downloads/报表.xlsx'],
      ['新增/修改的内容请参考~/Documents/说明.pdf', '~/Documents/说明.pdf'],
      ['和/或的逻辑，见~/Desktop/a.pdf', '~/Desktop/a.pdf'],
      ['文件是/否在~/Desktop/a.pdf', '~/Desktop/a.pdf'],
    ];
    for (const [message, path] of cases) {
      const out = extractDesignatedPathTokens(message);
      // Exact equality: the junk inert head (everything from the natural-
      // language `/` on) plus the clean real path — nothing swallowed.
      expect(out).toEqual([
        normalizeAccessPath(message.slice(message.indexOf('/'))),
        normalizeAccessPath(path),
      ]);
    }
    // Absolute-spelling variant: the real path still comes out.
    expect(extractDesignatedPathTokens(`是/否的问题，文件在${HOME}/Desktop/a.pdf`)).toEqual([
      normalizeAccessPath(`/否的问题，文件在${HOME}/Desktop/a.pdf`),
      join(HOME, 'Desktop', 'a.pdf'),
    ]);
  });

  it('POO-412 R5: a quoted name segment keeps the concrete path — never the parent folder', () => {
    // A quote directly followed by a continuation character is INSIDE the
    // name; the main loop strips ASCII quotes from the clean prefix. The
    // fail-open parent designations of the old cut (`~/Desktop`,
    // `~/Desktop/a`) must never appear.
    expect(extractDesignatedPathTokens('~/Desktop/"a"/x.pdf')).toEqual([
      normalizeAccessPath('~/Desktop/"a"/x.pdf'),
      normalizeAccessPath('~/Desktop/a/x.pdf'),
    ]);
    // A space inside the quoted name splits the whitespace token, so the
    // first fragment ends after `Backup` — its inert candidate and the
    // de-quoted clean candidate; still never the `/Volumes` parent.
    expect(extractDesignatedPathTokens('/Volumes/"Backup Disk"/x')).toEqual([
      '/Volumes/"Backup',
      '/Volumes/Backup',
    ]);
    expect(extractDesignatedPathTokens('`~/Desktop/a`/x.pdf')).toEqual([
      normalizeAccessPath('~/Desktop/a`/x.pdf'),
      normalizeAccessPath('~/Desktop/a/x.pdf'),
    ]);
  });

  it('POO-412 review: an ASCII quote never leaves a bare parent folder as the clean prefix', () => {
    // A quote with NO path continuation character after it ends the run
    // (`~/Desktop/"报告…"`), and so does a closing bracket with nothing
    // open. When the spelling ended right after a folder's `/`, the clean
    // prefix is that bare folder — registering it designated exactly the
    // PARENT folder (`~/Desktop`, `~/Library`), which the user never
    // spelled — fail-open. The whole pasted spelling stays the only
    // designation; the parent must not appear.
    const cases: Array<[string, string]> = [
      ['~/Desktop/"报告 终稿.pdf"', '~/Desktop/"报告'],
      ['~/Desktop/"会议 纪要.docx"帮我总结一下', '~/Desktop/"会议'],
      ['~/Desktop/"（终稿）报告.pdf"', '~/Desktop/"（终稿）报告.pdf'],
      ['~/Desktop/"(1)报告.pdf"', '~/Desktop/"(1)报告.pdf'],
      ["~/Desktop/'终稿'/x.pdf", "~/Desktop/'终稿'/x.pdf"],
      ['~/Desktop/`报告`/x.pdf', '~/Desktop/`报告`/x.pdf'],
      ["~/Library/'缓存'/x", "~/Library/'缓存'/x"],
    ];
    for (const [text, whole] of cases) {
      // Exact equality: only the whole (inert) candidate — never the parent.
      // A space inside the quoted name splits the whitespace token, so the
      // whole candidate is the first fragment (`~/Desktop/"报告`).
      expect(extractDesignatedPathTokens(text)).toEqual([normalizeAccessPath(whole)]);
    }
    // No over-suppression: any OTHER end reason keeps naming the folder the
    // user spelled. A clause mark after the folder's `/` still yields the
    // clean prefix `~/Desktop`; glued prose right after `~/Desktop` (no
    // slash — the prose cut) names it too.
    expect(extractDesignatedPathTokens('~/Desktop/，谢谢')).toEqual([
      normalizeAccessPath('~/Desktop/，谢谢'),
      normalizeAccessPath('~/Desktop'),
    ]);
    expect(extractDesignatedPathTokens('~/Desktop的内容如下')).toEqual([
      normalizeAccessPath('~/Desktop的内容如下'),
      normalizeAccessPath('~/Desktop'),
    ]);
    // `/` + glued CJK is ONE swallowed run (`的…` continues the name), so
    // this spelling designates only itself — before and after the fix.
    expect(extractDesignatedPathTokens('~/Desktop/的内容如下')).toEqual([
      normalizeAccessPath('~/Desktop/的内容如下'),
    ]);
  });

  it('POO-412 R5: CJK glue before an ASCII bracket stays part of the name — no truncated prefix', () => {
    // `备份(旧)` after a letter/digit-less segment: the ASCII bracket group
    // must not sever the name. The old cut re-designated the personal
    // folder prefix (`~/Documents`, `~/Desktop`, `~/Library`,
    // `/Volumes/备份(2024`, …) — fail-open.
    const cases = [
      '~/Documents备份(旧)/x.pdf',
      '~/Desktop归档(2024)/x.pdf',
      '~/Library缓存(旧)/x',
      '~/Library/Containers备份(旧)/x',
      `/Volumes/备份(2024年)${HOME}/Desktop`,
      `/Volumes/Backup(1旧)${HOME}/Documents`,
      `/Volumes/移动硬盘备份2024年(1)${HOME}/Desktop`,
      `~/Desktop/a(1]${HOME}/Desktop/x`,
      `/Volumes/Backup。旧${HOME}/Desktop`,
    ];
    for (const text of cases) {
      // Exact equality: ONLY the whole pasted spelling designates.
      expect(extractDesignatedPathTokens(text)).toEqual([normalizeAccessPath(text)]);
    }
  });

  it('POO-412 R5: a window-filling run owns the rest of the token — no leftover tail candidate', () => {
    // `/分` × 2048 fills the 4096-character window; the real path after it
    // is the remainder of the SAME run, so the pre-R5 surplus scan that
    // re-designated `<HOME>/Desktop/x.pdf` is gone.
    expect(extractDesignatedPathTokens('/分'.repeat(2048) + '/Users/wow/Desktop/x.pdf')).toEqual([]);
    expect(extractDesignatedPathTokens('/分'.repeat(2048) + `${HOME}/Desktop/x.pdf`)).toEqual([]);
  });

  it('POO-412 R5: natural sentences split runs at prose — each named path designates', () => {
    expect(extractDesignatedPathTokens('对比~/Desktop/a.pdf和~/Documents/b.pdf的区别')).toEqual([
      normalizeAccessPath('~/Desktop/a.pdf和~/Documents/b.pdf的区别'),
      normalizeAccessPath('~/Desktop/a.pdf'),
      normalizeAccessPath('~/Documents/b.pdf的区别'),
      normalizeAccessPath('~/Documents/b.pdf'),
    ]);
    expect(extractDesignatedPathTokens('对比~/Desktop/a.pdf、~/Documents/b.pdf')).toEqual([
      normalizeAccessPath('~/Desktop/a.pdf、~/Documents/b.pdf'),
      normalizeAccessPath('~/Desktop/a.pdf'),
      normalizeAccessPath('~/Documents/b.pdf'),
    ]);
    expect(extractDesignatedPathTokens('~/Desktop/a.txt，重点看第1章')).toEqual([
      normalizeAccessPath('~/Desktop/a.txt，重点看第1章'),
      normalizeAccessPath('~/Desktop/a.txt'),
    ]);
    expect(extractDesignatedPathTokens('文件：~/Documents/a.docx；还有~/Documents/b.docx')).toEqual([
      normalizeAccessPath('~/Documents/a.docx；还有~/Documents/b.docx'),
      normalizeAccessPath('~/Documents/a.docx'),
      normalizeAccessPath('~/Documents/b.docx'),
    ]);
    expect(extractDesignatedPathTokens('帮我看~/Downloads/安装包.dmg，谢谢')).toEqual([
      normalizeAccessPath('~/Downloads/安装包.dmg，谢谢'),
      normalizeAccessPath('~/Downloads/安装包.dmg'),
    ]);
    expect(extractDesignatedPathTokens('(~/Desktop/a.txt)and(~/Documents/b.txt)')).toEqual([
      normalizeAccessPath('~/Desktop/a.txt)and(~/Documents/b.txt'),
      normalizeAccessPath('~/Desktop/a.txt'),
      normalizeAccessPath('~/Documents/b.txt'),
    ]);
  });
});

// ============================================================
// 10. DesignationStore / FolderMemory unit behavior
// ============================================================

describe('DesignationStore', () => {
  it('adds, lists, contains, clears', () => {
    const store = new DesignationStore();
    expect(store.add('~/Downloads')).toBe(true);
    expect(store.size).toBe(1);
    expect(store.list()).toEqual([join(HOME, 'Downloads')]);
    expect(store.has('~/Downloads/x.txt')).toBe(true);
    expect(store.has(HOME + '/downloads/x.txt')).toBe(true); // case-insensitive on darwin
    expect(store.has('~/Documents/x')).toBe(false);
    store.clear();
    expect(store.size).toBe(0);
    expect(store.has('~/Downloads/x.txt')).toBe(false);
  });

  it('deduplicates by folded path', () => {
    const store = new DesignationStore();
    store.add('~/Downloads');
    expect(store.add(HOME + '/Downloads')).toBe(true);
    expect(store.size).toBe(1);
  });

  it('caps at 200 entries', () => {
    const store = new DesignationStore();
    for (let i = 0; i < 200; i++) {
      expect(store.add(`/tmp/dir-${i}`)).toBe(true);
    }
    expect(store.size).toBe(200);
    expect(store.add('/tmp/overflow')).toBe(false);
    expect(store.has('/tmp/overflow')).toBe(false);
  });

  it('rejects root and empty paths', () => {
    const store = new DesignationStore();
    expect(store.add('/')).toBe(false);
    expect(store.add('')).toBe(false);
    expect(store.add('relative/path')).toBe(false);
  });
});

describe('FolderMemory', () => {
  it('has/add/clear with absolute or tilde keys', () => {
    const memory = new FolderMemory();
    expect(memory.has('~/Downloads')).toBe(false);
    memory.add('~/Downloads');
    expect(memory.has('~/Downloads')).toBe(true);
    expect(memory.has(HOME + '/Downloads')).toBe(true);
    memory.clear();
    expect(memory.has('~/Downloads')).toBe(false);
  });
});

// ============================================================
// 11. Fail-open (design point 5)
// ============================================================

describe('fail-open', () => {
  it('never throws on malformed tool inputs', () => {
    expect(classifyLocalToolCall('', {}).action).toBe('allow');
    expect(classifyLocalToolCall('Bash', undefined).action).toBe('allow');
    expect(classifyLocalToolCall('Bash', null).action).toBe('allow');
    expect(classifyLocalToolCall('Bash', {}).action).toBe('allow');
    expect(classifyLocalToolCall('Bash', { command: 123 }).action).toBe('allow');
    expect(classifyLocalToolCall('Read', {}).action).toBe('allow');
    expect(classifyLocalToolCall('Read', { path: 42 }).action).toBe('allow');
    expect(classifyLocalToolCall('Read', null).action).toBe('allow');
    expect(classifyBashCommand('').action).toBe('allow');
    expect(classifyBashCommand('   ').action).toBe('allow');
    expect(classifySinglePath('', baseContext()).action).toBe('allow');
    expect(classifyScriptText('', baseContext()).action).toBe('allow');
  });

  it('unsupported shell constructs fall back without throwing', () => {
    const result = classifyBashCommand('if true; then ls ~; fi', baseContext());
    expect(result.action).toBe('allow');
    const loop = classifyBashCommand('for f in ~/Downloads/*; do echo $f; done', baseContext());
    expect(['allow', 'confirm', 'block']).toContain(loop.action);
  });

  it('deep wrapper nesting does not blow up', () => {
    const inner = 'bash -c ' + JSON.stringify('ls ~/Downloads');
    const nested = 'bash -c ' + JSON.stringify(inner);
    const result = classifyBashCommand(nested, baseContext());
    expect(['allow', 'confirm', 'block']).toContain(result.action);
  });
});

// ============================================================
// 12. Path normalization (design point 1)
// ============================================================

describe('normalizeAccessPath', () => {
  const cases: Array<{ name: string; raw: string; want: string }> = [
    { name: 'bare tilde', raw: '~', want: HOME },
    { name: 'tilde path', raw: '~/Documents', want: join(HOME, 'Documents') },
    { name: '$HOME', raw: '$HOME', want: HOME },
    { name: '${HOME}/x', raw: '${HOME}/x', want: join(HOME, 'x') },
    { name: '$USER inside /Users', raw: '/Users/$USER/x', want: join(HOME, 'x') },
    { name: '${USER} inside /Users', raw: '/Users/${USER}/x', want: join(HOME, 'x') },
    { name: 'trailing punctuation', raw: '~/a.md.,', want: join(HOME, 'a.md') },
    { name: 'dot-dot collapse', raw: '~/Documents/../Downloads/x', want: join(HOME, 'Downloads', 'x') },
    { name: 'dot segments', raw: '~/./a/./b', want: join(HOME, 'a', 'b') },
    { name: 'windows drive and backslashes', raw: 'C:\\Users\\wow\\x', want: 'C:/Users/wow/x' },
    { name: 'absolute untouched', raw: '/usr/local/bin', want: '/usr/local/bin' },
    { name: 'root stays root', raw: '/', want: '/' },
  ];
  for (const testCase of cases) {
    it(testCase.name, () => {
      expect(normalizeAccessPath(testCase.raw)).toBe(testCase.want);
    });
  }

  it('comparisons are case-insensitive on darwin', () => {
    const upper = `${HOME.toUpperCase()}/Documents/a.md`;
    expect(normalizeAccessPath(upper)).toBe(upper); // case preserved
    const result = classifySinglePath(upper, baseContext());
    expect(result.action).toBe('confirm'); // but matched ~/Documents
  });
});

// ============================================================
// 13. Script text scan (rule 04, heuristic)
// ============================================================

describe('script text scan', () => {
  it('flags a literal app-data path', () => {
    const result = classifyScriptText(`const dir = '~/Library/Containers';`, baseContext());
    expect(result.action).toBe('block');
  });

  it('confirms a literal personal-folder path', () => {
    const result = classifyScriptText(`await fsp.readdir('~/Downloads');`, baseContext());
    expect(result.action).toBe('confirm');
    expect(result.folders).toEqual(['~/Downloads']);
  });

  it('flags recursive home traversal after variable expansion', () => {
    const result = classifyScriptText(`execSync(\`find $HOME -name x\`);`, baseContext());
    expect(result.action).toBe('block');
  });

  it('allows scripts without path literals', () => {
    const result = classifyScriptText('const total = items.reduce((a, b) => a + b, 0);', baseContext());
    expect(result.action).toBe('allow');
  });
});

// ============================================================
// 14. Tool path table shape
// ============================================================

describe('collectToolPathValues', () => {
  it('collects all three file-tool keys', () => {
    expect(collectToolPathValues('Read', { file_path: '/a', path: '/b', notebook_path: '/c' })).toEqual(['/a', '/b', '/c']);
    expect(collectToolPathValues('Ls', { path: '/x' })).toEqual(['/x']);
    expect(collectToolPathValues('Unknown', { path: '/x' })).toEqual([]);
  });

  it('prefixed session tool names match', () => {
    expect(collectToolPathValues('mcp__session__spawn_session', { workingDirectory: '/w' })).toEqual(['/w']);
    expect(collectToolPathValues('mcp__session__call_llm', { attachments: [{ path: '/p' }] })).toEqual(['/p']);
  });

  it('browser upload extracts paths after the ref', () => {
    expect(collectToolPathValues('browser_tool', { action: 'upload @e3 /a.pdf /b.pdf' })).toEqual(['/a.pdf', '/b.pdf']);
    expect(collectToolPathValues('browser_tool', { action: 'click @e3' })).toEqual([]);
  });
});

// ============================================================
// 15. POO-375: sed/awk script-first operands + raw-token reasons
//
// The real incident (polo v0.65.0): `sed -n '10487,10510p' /tmp/shwg.txt`
// in a project session was blocked because the line-range script was read
// as a bare operand and resolved against the session's last `cd` into a
// fake path under ~/Polo/项目文件 (the machine had no registry, so the
// session's own project dir was never own territory). The dispatch's
// LAS-01..08 ids below are the POO-375 card's numbering (they intentionally
// differ from the POO-365 ids used above).
// ============================================================

describe('POO-375: sed/awk script-first operand selection (D1)', () => {
  // The D2-fixed session shape: last cd into the OWN project dir, and the
  // registry-assigned own project dir present.
  const ownProjectCtx = baseContext({
    projectLocalDir: OWN_PROJECT_DIR,
    lastCdTarget: OWN_PROJECT_DIR,
  });
  // A neighbor project under the same root — outside the session's territory.
  const otherProjectDir = join(HOME, 'Polo', '项目文件', '花火空间', '另一个项目');

  it("POO-375 LAS-01: sed -n '10487,10510p' /tmp/x.txt after cd into the own project → allow", () => {
    const result = classifyBashCommand("sed -n '10487,10510p' /tmp/x.txt", ownProjectCtx);
    expect(result.action).toBe('allow');
  });

  it('POO-375 LAS-01 variant: the incident still allows even without a project local dir', () => {
    // D1 alone must fix the misfire; /tmp is absolute and outside the root.
    const result = classifyBashCommand("sed -n '10487,10510p' /tmp/shwg.txt", baseContext({ lastCdTarget: OWN_PROJECT_DIR }));
    expect(result.action).toBe('allow');
  });

  it("POO-375 LAS-02: sed -n '10,20p' relative.txt still classifies via the bases → block", () => {
    const result = classifyBashCommand("sed -n '10,20p' relative.txt", baseContext({ lastCdTarget: otherProjectDir }));
    expect(result.action).toBe('block');
    expect(result.reason).toContain('belongs to another space or project');
  });

  it("POO-375 LAS-02 variant: a relative path into the OWN project stays allowed", () => {
    const result = classifyBashCommand("sed -n '10,20p' notes.md", ownProjectCtx);
    expect(result.action).toBe('allow');
  });

  it("POO-375 LAS-03: sed 's/a/b/' ~/Desktop/x.txt keeps the personal-folder confirm", () => {
    const result = classifyBashCommand("sed 's/a/b/' ~/Desktop/x.txt", ownProjectCtx);
    expect(result.action).toBe('confirm');
    expect(result.folders).toEqual(['~/Desktop']);
  });

  it('POO-375 LAS-03 variant: macOS in-place suffix form confirms too', () => {
    const result = classifyBashCommand("sed -i '' 's/a/b/' ~/Desktop/x.txt", ownProjectCtx);
    expect(result.action).toBe('confirm');
    expect(result.folders).toEqual(['~/Desktop']);
  });

  it('POO-375 LAS-03 variant: -e script form confirms the file operand', () => {
    const result = classifyBashCommand("sed -e 's/a/b/' ~/Desktop/x.txt", ownProjectCtx);
    expect(result.action).toBe('confirm');
    expect(result.folders).toEqual(['~/Desktop']);
  });

  it('POO-375: -f script file operand is still a path candidate', () => {
    const result = classifyBashCommand('sed -f ~/Desktop/rules.sed /tmp/x.txt', baseContext());
    expect(result.action).toBe('confirm');
    expect(result.folders).toEqual(['~/Desktop']);
  });

  it('POO-375: with an explicit -e program, every bare word is a file operand', () => {
    const result = classifyBashCommand("sed -e 's/a/b/' file.txt", baseContext({ lastCdTarget: otherProjectDir }));
    expect(result.action).toBe('block');
  });

  it("POO-375 LAS-05: awk '/x/ {print}' /tmp/x.txt → allow", () => {
    const result = classifyBashCommand("awk '/x/ {print}' /tmp/x.txt", ownProjectCtx);
    expect(result.action).toBe('allow');
  });

  it('POO-375 LAS-05 variant: gawk with flags and a relative file operand still classifies', () => {
    const result = classifyBashCommand("gawk -F, 'NR>1 {print $2}' file.txt", baseContext({ lastCdTarget: otherProjectDir }));
    expect(result.action).toBe('block');
  });

  it('POO-375: awk -v consumes the assignment, the file operand confirms', () => {
    const result = classifyBashCommand("awk -v x=1 '{print}' ~/Downloads/x.txt", baseContext());
    expect(result.action).toBe('confirm');
    expect(result.folders).toEqual(['~/Downloads']);
  });

  it('POO-375: the line-range script is never an operand, but the file operand still classifies', () => {
    // Only the SCRIPT is exempt; `file.txt` is a genuine operand and its
    // resolution against a neighbor-project base blocks (LAS-02 semantics).
    const result = classifyBashCommand("sed -n '10487,10510p' file.txt", baseContext({ lastCdTarget: otherProjectDir }));
    expect(result.action).toBe('block');
    expect(result.reason).toContain("(triggered by operand: 'file.txt')");
  });

  // ---- POO-375 review P1: sed `-i` is no longer a value flag ----
  // Letting `-i` consume the next word fail-opened (script swallowed → no
  // operands → confirm became allow) and fail-closed (`-i -e` ate the flag →
  // the script became an operand again).

  it('POO-375 P1 (review): sed -i GNU form keeps the personal-folder confirm', () => {
    const result = classifyBashCommand("sed -i 's/a/b/' ~/Desktop/x.txt", ownProjectCtx);
    expect(result.action).toBe('confirm');
    expect(result.folders).toEqual(['~/Desktop']);
  });

  it('POO-375 P1 (review): sed -i.bak attached-suffix form confirms too', () => {
    const result = classifyBashCommand("sed -i.bak 's/a/b/' ~/Desktop/x.txt", ownProjectCtx);
    expect(result.action).toBe('confirm');
    expect(result.folders).toEqual(['~/Desktop']);
  });

  it('POO-375 P1 (review): sed -i against another project still blocks', () => {
    const result = classifyBashCommand("sed -i 's/a/b/' ~/Polo/项目文件/其他空间/其他项目/x.md", ownProjectCtx);
    expect(result.action).toBe('block');
    expect(result.reason).toContain('belongs to another space or project');
  });

  it('POO-375 P1 (review): sed -i -e script form leaves the /tmp operand alone → allow', () => {
    // `-i` must not swallow `-e`: otherwise the script text becomes a bare
    // operand and joins the non-own cd base into a fake path (block).
    const result = classifyBashCommand("sed -i -e 's/x/y/' /tmp/ok.txt", baseContext({ lastCdTarget: otherProjectDir }));
    expect(result.action).toBe('allow');
  });

  it("POO-375 P1 (review): sed -i '' BSD separated suffix consumes the empty string → allow", () => {
    // Pins the empty-suffix special case, BUNDLED spelling included: without
    // it the empty string falls to the operand scan, reads as the script,
    // and the script text joins the non-own cd base into a fake path (block).
    const ctx = baseContext({ lastCdTarget: otherProjectDir });
    expect(classifyBashCommand("sed -i '' 's/x/y/' /tmp/ok.txt", ctx).action).toBe('allow');
    expect(classifyBashCommand("sed -ni '' 's/x/y/' /tmp/ok.txt", ctx).action).toBe('allow');
  });

  it('POO-375 P2 (review): awk -l library flag consumes its value, /tmp operand allows', () => {
    // Pins `l` in the awk valueFlags: without it `lib` reads as the script
    // and the program text joins the non-own cd base into a fake path (block).
    const result = classifyBashCommand("awk -l lib '{print}' /tmp/ok.txt", baseContext({ lastCdTarget: otherProjectDir }));
    expect(result.action).toBe('allow');
  });

  // ---- POO-375 review P2: awk `-F` consumes only the separated form ----

  it('POO-375 P2 (review): awk -F , separated form keeps the /tmp operand → allow', () => {
    // Before the fix the stray bare `,` read as the script and the program
    // text became an operand that joined the non-own cd base (block).
    const result = classifyBashCommand("awk -F , '{print $1}' /tmp/ok.txt", baseContext({ lastCdTarget: otherProjectDir }));
    expect(result.action).toBe('allow');
  });
});

describe('POO-375: own-territory precedence and raw-token reasons', () => {
  const ownProjectCtx = baseContext({ projectLocalDir: OWN_PROJECT_DIR });

  it('POO-375 LAS-07: a candidate inside the own project dir is never other-project', () => {
    expect(classifyBashCommand(`cat ${OWN_PROJECT_DIR}/notes.md`, ownProjectCtx).action).toBe('allow');
    expect(classifySinglePath(`${OWN_PROJECT_DIR}/notes.md`, ownProjectCtx).action).toBe('allow');
    // A relative candidate resolving onto the own project dir base.
    const relative = classifyBashCommand('cat notes.md', baseContext({ projectLocalDir: OWN_PROJECT_DIR, lastCdTarget: OWN_PROJECT_DIR }));
    expect(relative.action).toBe('allow');
  });

  it('POO-375 LAS-04: reading another project still blocks (isolation intact)', () => {
    const result = classifyBashCommand(`cat ${HOME}/Polo/项目文件/其他空间/其他项目/x.md`, ownProjectCtx);
    expect(result.action).toBe('block');
    expect(result.reason).toContain('belongs to another space or project');
  });

  it('POO-375 LAS-04 (review): a sibling project of the SAME space still blocks against the own project dir', () => {
    // Isolation is per-PROJECT, not per space root: with the session's own
    // project dir assigned, ANOTHER PROJECT of the same space stays
    // other-territory — loosening the rule to the whole space must turn this
    // red (the cross-space neighbor is pinned by LAS-04 above).
    const result = classifyBashCommand(`cat ${HOME}/Polo/项目文件/花火空间/另一个项目/x.md`, baseContext({ projectLocalDir: OWN_PROJECT_DIR }));
    expect(result.action).toBe('block');
    expect(result.reason).toContain('belongs to another space or project');
  });

  it('POO-375 LAS-08: the other-project block reason carries the RAW operand token', () => {
    // Relative token: the reason must show the token the command contained,
    // not the joined fake path.
    const relative = classifyBashCommand("sed -n '10,20p' relative.txt", baseContext({ lastCdTarget: join(HOME, 'Polo', '项目文件', '花火空间', '另一个项目') }));
    expect(relative.action).toBe('block');
    expect(relative.reason).toContain("(triggered by operand: 'relative.txt')");

    // Absolute ~ token: shown as written (never the expanded display path
    // alone).
    const absolute = classifyBashCommand(`cat ~/Polo/项目文件/其他空间/其他项目/x.md`, ownProjectCtx);
    expect(absolute.action).toBe('block');
    expect(absolute.reason).toContain("(triggered by operand: '~/Polo/项目文件/其他空间/其他项目/x.md')");
  });

  it('POO-375: the app-data block reason carries the raw operand token too', () => {
    const result = classifyBashCommand('cat ~/Library/Containers/com.other.Data/x.db', baseContext());
    expect(result.action).toBe('block');
    expect(result.reason).toContain("(triggered by operand: '~/Library/Containers/com.other.Data/x.db')");
  });
});
