/**
 * Tests for the Local File Access Scope Guard (POO-365 / POO-425).
 *
 * Table-driven cases for:
 * - the POO-425 result shape: restricted results are `confirm` + one target
 *   (personal_folder / app_folder / other_project / computer_search); the
 *   classifier never produces `block`
 * - whole-machine sweep detection (recursive home/~/Library/catalog-parent/
 *   project-root/startup-volume traversals, bare mdfind, recursive copy at
 *   those roots)
 * - bash variants: cd chains, redirects, wrappers, globs, $USER, startup volume
 * - easy-to-misjudge forms: echo, commit messages, heredoc bodies (LAS-23)
 * - the incident command itself
 * - file-tool and session-tool path keys across Pi / Claude naming (LAS-27)
 * - structural designation (rule 01), per-session folder memory (rule 08),
 *   literal designation from recent user messages and remembered grant
 *   locations (POO-425)
 * - fail-open behavior
 */
import { describe, it, expect } from 'bun:test';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import {
  classifyBashCommand,
  classifyLocalToolCall,
  classifySinglePath,
  classifyScriptText,
  commandLeavesForLocationMemory,
  normalizeAccessPath,
  deriveLastCdTarget,
  collectToolPathValues,
  DesignationStore,
  FolderMemory,
  LOCAL_ACCESS_GUIDANCE,
  LOCAL_PROJECT_FILES_ROOT,
  type LocalAccessScopeContext,
  type LocalAccessResult,
  type LocalAccessTarget,
} from '../local-access-scope.ts';
import { prepareContext } from '../literal-designation.ts';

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
  expected: 'allow' | 'confirm';
  /** Restricted tier the confirm target must carry. */
  targetKind?: LocalAccessTarget['kind'];
  /** Personal-folder display keys the legacy confirm field must list (exact set). */
  folders?: string[];
  /** Plain-language label the confirm target must carry. */
  label?: string;
  /** Normalized root the confirm target must carry. */
  root?: string;
  /** Project name an other_project target must carry. */
  project?: string;
}

function runBashTable(cases: BashCase[]): void {
  for (const testCase of cases) {
    it(testCase.name, () => {
      const result = classifyBashCommand(testCase.command, testCase.ctx ?? baseContext());
      expect(result.action).toBe(testCase.expected);
      if (testCase.expected === 'confirm') {
        expect(result.target).toBeDefined();
        if (testCase.targetKind) expect(result.target?.kind).toBe(testCase.targetKind);
        if (testCase.label) expect(result.target?.label).toBe(testCase.label);
        if (testCase.root) expect(result.target?.root).toBe(testCase.root);
        if (testCase.project) expect(result.target?.project).toBe(testCase.project);
        if (testCase.targetKind === 'personal_folder') {
          expect((result.folders ?? []).length).toBeGreaterThan(0);
        }
      }
      if (testCase.folders) {
        expect(result.folders).toEqual(testCase.folders);
      }
    });
  }
}

interface ToolCase {
  name: string;
  toolName: string;
  input: Record<string, unknown>;
  ctx?: LocalAccessScopeContext;
  expected: 'allow' | 'confirm';
  targetKind?: LocalAccessTarget['kind'];
  folders?: string[];
  label?: string;
  root?: string;
  project?: string;
}

function runToolTable(cases: ToolCase[]): void {
  for (const testCase of cases) {
    it(testCase.name, () => {
      const result = classifyLocalToolCall(testCase.toolName, testCase.input, testCase.ctx ?? baseContext());
      expect(result.action).toBe(testCase.expected);
      if (testCase.expected === 'confirm') {
        expect(result.target).toBeDefined();
        if (testCase.targetKind) expect(result.target?.kind).toBe(testCase.targetKind);
        if (testCase.label) expect(result.target?.label).toBe(testCase.label);
        if (testCase.root) expect(result.target?.root).toBe(testCase.root);
        if (testCase.project) expect(result.target?.project).toBe(testCase.project);
        if (testCase.targetKind === 'personal_folder') {
          expect((result.folders ?? []).length).toBeGreaterThan(0);
        }
      }
      if (testCase.folders) {
        expect(result.folders).toEqual(testCase.folders);
      }
    });
  }
}

function expectTarget(result: LocalAccessResult, kind: LocalAccessTarget['kind']): LocalAccessTarget {
  expect(result.action).toBe('confirm');
  expect(result.target?.kind).toBe(kind);
  return result.target as LocalAccessTarget;
}

// ============================================================
// 1. The incident command + whole-machine sweeps
// ============================================================

describe('incident command and whole-machine sweeps', () => {
  runBashTable([
    {
      name: 'the original incident command asks as a computer search',
      command: `find ${HOME} -iname "*主持与现场*" -not -path "*/node_modules/*"`,
      expected: 'confirm',
      targetKind: 'computer_search',
      root: HOME,
    },
    { name: 'find ~ asks as a computer search (LAS-02)', command: 'find ~ -iname "*x*"', expected: 'confirm', targetKind: 'computer_search' },
    { name: 'grep -r rooted at home', command: 'grep -r pattern ~', expected: 'confirm', targetKind: 'computer_search' },
    { name: 'rg rooted at home', command: 'rg pattern ~', expected: 'confirm', targetKind: 'computer_search' },
    { name: 'fd rooted at home', command: 'fd pattern ~', expected: 'confirm', targetKind: 'computer_search' },
    { name: 'ls -R ~', command: 'ls -R ~', expected: 'confirm', targetKind: 'computer_search' },
    { name: 'tree ~', command: 'tree ~', expected: 'confirm', targetKind: 'computer_search' },
    { name: 'du ~', command: 'du ~', expected: 'confirm', targetKind: 'computer_search' },
    { name: 'find on home parent /Users', command: 'find /Users -maxdepth 1', expected: 'confirm', targetKind: 'computer_search' },
    { name: 'find / (whole disk)', command: 'find / -name x', expected: 'confirm', targetKind: 'computer_search' },
    {
      name: 'find on the Data-volume spelling of home',
      command: `find /System/Volumes/Data/Users/${HOME.split('/').pop()} -name x`,
      expected: 'confirm',
      targetKind: 'computer_search',
    },
    { name: 'find ~/Library sweeps the whole library', command: 'find ~/Library -name x', expected: 'confirm', targetKind: 'computer_search' },
    {
      name: 'find on the project files root',
      command: `find ${HOME}/Polo/项目文件 -name x`,
      ctx: baseContext({ projectLocalDir: OWN_PROJECT_DIR }),
      expected: 'confirm',
      targetKind: 'computer_search',
    },
    { name: 'mdfind -onlyin ~', command: 'mdfind -onlyin ~ 主持稿', expected: 'confirm', targetKind: 'computer_search' },
    { name: 'bare mdfind (whole-machine index)', command: 'mdfind 主持稿', expected: 'confirm', targetKind: 'computer_search' },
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
      name: 'recursive search in a plain home subdirectory is not a whole-machine sweep',
      command: `find ${HOME}/project -name x`,
      expected: 'allow',
    },
    { name: 'git log', command: 'git log --oneline -5', expected: 'allow' },
  ]);
});

// ============================================================
// 3. Personal folders: confirm targets (LAS-03)
// ============================================================

describe('personal folders confirm with a personal_folder target', () => {
  runBashTable([
    {
      name: 'find ~/Downloads',
      command: 'find ~/Downloads -name x',
      expected: 'confirm',
      targetKind: 'personal_folder',
      folders: ['~/Downloads'],
      label: '下载',
      root: join(HOME, 'Downloads'),
    },
    {
      name: 'recursive search rooted at ~/Documents confirms',
      command: 'grep -r pattern ~/Documents',
      expected: 'confirm',
      targetKind: 'personal_folder',
      folders: ['~/Documents'],
    },
    { name: 'ls ~/Desktop', command: 'ls ~/Desktop', expected: 'confirm', targetKind: 'personal_folder', folders: ['~/Desktop'] },
    { name: 'home-level glob in a listing command', command: 'ls ~/*', expected: 'confirm', targetKind: 'personal_folder' },
    {
      name: 'partial glob matching only Downloads',
      command: 'ls ~/Down*',
      expected: 'confirm',
      targetKind: 'personal_folder',
      folders: ['~/Downloads'],
    },
    {
      name: 'mdfind -onlyin ~/Downloads',
      command: 'mdfind -onlyin ~/Downloads 主持稿',
      expected: 'confirm',
      targetKind: 'personal_folder',
      folders: ['~/Downloads'],
    },
    {
      name: 'recursive copy sourced in a personal folder confirms',
      command: 'cp -r ~/Downloads/x.zip ~/tmp/',
      expected: 'confirm',
      targetKind: 'personal_folder',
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

describe('the personal-folder trio and removable volumes map to personal_folder targets', () => {
  runToolTable([
    {
      name: 'Desktop read',
      toolName: 'Read',
      input: { file_path: '~/Desktop/a.pdf' },
      expected: 'confirm',
      targetKind: 'personal_folder',
      label: '桌面',
      root: join(HOME, 'Desktop'),
    },
    {
      name: 'Documents read',
      toolName: 'Read',
      input: { path: '~/Documents/报告.pdf' },
      expected: 'confirm',
      targetKind: 'personal_folder',
      label: '文稿',
      root: join(HOME, 'Documents'),
    },
    {
      name: 'Downloads read',
      toolName: 'Read',
      input: { path: '~/Downloads/安装包.dmg' },
      expected: 'confirm',
      targetKind: 'personal_folder',
      label: '下载',
      root: join(HOME, 'Downloads'),
    },
    {
      name: 'removable volume is a personal folder',
      toolName: 'Ls',
      input: { path: '/Volumes/Backup' },
      ctx: baseContext({ startupVolumeName: 'Macintosh HD' }),
      expected: 'confirm',
      targetKind: 'personal_folder',
      label: 'Backup',
      root: '/Volumes/Backup',
    },
  ]);
});

// ============================================================
// 4. App data & cloud containers: confirm + app_folder target
// ============================================================

describe('app data and cloud containers confirm with an app_folder target', () => {
  runBashTable([
    {
      name: 'a recursive sweep of a whole catalog parent is a computer search',
      command: 'find ~/Library/CloudStorage -name x',
      expected: 'confirm',
      targetKind: 'computer_search',
    },
    {
      name: 'ls inside a container asks for that app',
      command: 'ls ~/Library/Containers/com.foo',
      expected: 'confirm',
      targetKind: 'app_folder',
      label: 'com.foo',
      root: join(HOME, 'Library', 'Containers', 'com.foo'),
    },
    {
      name: 'listing a per-child catalog parent itself asks as app data',
      command: 'ls "~/Library/Group Containers"',
      expected: 'confirm',
      targetKind: 'app_folder',
      label: '应用组容器',
    },
    { name: 'grep -r inside Mail asks for Mail', command: 'grep -r x ~/Library/Mail', expected: 'confirm', targetKind: 'app_folder', label: '邮件' },
    {
      name: 'non-recursive access to Mail still asks',
      command: 'cat ~/Library/Mail/envelope',
      expected: 'confirm',
      targetKind: 'app_folder',
    },
    {
      name: 'a recursive sweep inside one app container stays that app card',
      command: 'find ~/Library/Containers/com.foo/Data -name x',
      expected: 'confirm',
      targetKind: 'app_folder',
      root: join(HOME, 'Library', 'Containers', 'com.foo'),
    },
    {
      name: 'the WeChat container maps to its plain-language name',
      command: 'find ~/Library/Containers/com.tencent.xinWeChat -name x',
      expected: 'confirm',
      targetKind: 'app_folder',
      label: '微信',
      root: join(HOME, 'Library', 'Containers', 'com.tencent.xinWeChat'),
    },
    {
      name: 'a recursive sweep of ~/Library is a computer search, not an app card',
      command: 'find ~/Library -name x',
      expected: 'confirm',
      targetKind: 'computer_search',
    },
    { name: '~/Library itself only lists, and listing is allowed', command: 'ls ~/Library', expected: 'allow' },
    {
      name: 'Polo AI inside Application Support is not app data',
      command: 'ls ~/Library/Application\\ Support/Polo\\ AI',
      expected: 'allow',
    },
    {
      name: 'another app inside Application Support asks',
      command: 'ls ~/Library/Application\\ Support/OtherApp',
      expected: 'confirm',
      targetKind: 'app_folder',
      label: 'OtherApp',
    },
  ]);

  it('explicit designation of a container path allows it (rule 01)', () => {
    const designations = new DesignationStore();
    designations.add('~/Library/Containers/com.foo');
    const result = classifyBashCommand('ls ~/Library/Containers/com.foo', baseContext({ designatedPaths: designations }));
    expect(result.action).toBe('allow');
  });
});

describe('Windows chat-app folders are app data too (platform seam)', () => {
  runToolTable([
    {
      name: 'Documents\\WeChat Files',
      toolName: 'Read',
      input: { path: '~\\Documents\\WeChat Files\\x.db' },
      ctx: baseContext({ platform: 'win32' }),
      expected: 'confirm',
      targetKind: 'app_folder',
      label: '微信',
      root: join(HOME, 'Documents', 'WeChat Files'),
    },
    {
      name: 'Documents\\WXWork',
      toolName: 'Read',
      input: { path: '~\\Documents\\WXWork\\x.db' },
      ctx: baseContext({ platform: 'win32' }),
      expected: 'confirm',
      targetKind: 'app_folder',
      label: '企业微信',
      root: join(HOME, 'Documents', 'WXWork'),
    },
  ]);
});

// ============================================================
// 5. Other spaces / projects under ~/Polo/项目文件 (LAS-21)
// ============================================================

describe('other spaces and projects confirm with an other_project target', () => {
  const ctx = baseContext({ projectLocalDir: OWN_PROJECT_DIR });
  runBashTable([
    {
      name: 'reading another space asks for that project',
      command: `cat ${HOME}/Polo/项目文件/其他空间/其他项目/notes.md`,
      ctx,
      expected: 'confirm',
      targetKind: 'other_project',
      project: '其他项目',
      label: '项目「其他项目」',
      root: join(HOME, 'Polo', '项目文件', '其他空间', '其他项目'),
    },
    {
      name: 'listing the project files root asks',
      command: `ls ${HOME}/Polo/项目文件`,
      ctx,
      expected: 'confirm',
      targetKind: 'other_project',
    },
    {
      name: 'reading the own project dir is allowed',
      command: `cat ${OWN_PROJECT_DIR}/readme.md`,
      ctx,
      expected: 'allow',
    },
    {
      name: 'a recursive search inside one other project asks for that project',
      command: `grep -r x '~/Polo/项目文件/其他空间/其他项目'`,
      ctx,
      expected: 'confirm',
      targetKind: 'other_project',
      project: '其他项目',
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
      targetKind: 'personal_folder',
      folders: ['~/Documents'],
    },
    {
      name: 'redirect into Downloads',
      command: 'grep -r x . > ~/Downloads/out.txt',
      expected: 'confirm',
      targetKind: 'personal_folder',
      folders: ['~/Downloads'],
    },
    {
      name: 'append redirect into Desktop',
      command: 'echo done >> ~/Desktop/log.txt',
      expected: 'confirm',
      targetKind: 'personal_folder',
      folders: ['~/Desktop'],
    },
    { name: 'bash -c wrapping a home sweep asks', command: 'bash -c "find ~ -name x"', expected: 'confirm', targetKind: 'computer_search' },
    { name: 'sh -c wrapping a home sweep asks', command: `sh -c 'grep -r x ~'`, expected: 'confirm', targetKind: 'computer_search' },
    { name: 'sudo wrapping a home sweep asks', command: 'sudo find ~ -name x', expected: 'confirm', targetKind: 'computer_search' },
    {
      name: 'xargs pipeline keeps the personal-folder confirm',
      command: 'ls ~/Desktop | xargs file',
      expected: 'confirm',
      targetKind: 'personal_folder',
      folders: ['~/Desktop'],
    },
    {
      name: '$USER expands to the home owner',
      command: 'cat /Users/$USER/Documents/a.md',
      expected: 'confirm',
      targetKind: 'personal_folder',
      folders: ['~/Documents'],
    },
    {
      name: '${USER} expands too',
      command: 'cat ${HOME}/../${USER}/Documents/a.md',
      expected: 'confirm',
      targetKind: 'personal_folder',
      folders: ['~/Documents'],
    },
    {
      name: 'startup volume sweep is a computer search, not a personal-folder confirm',
      command: 'find "/Volumes/Macintosh HD" -iname x -not -path "*/node_modules/*"',
      ctx: baseContext({ startupVolumeName: 'Macintosh HD' }),
      expected: 'confirm',
      targetKind: 'computer_search',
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
      targetKind: 'personal_folder',
      folders: ['/Volumes/Backup'],
    },
    {
      name: 'removable volume recursive scan confirms',
      command: 'find /Volumes/Backup -name x',
      ctx: baseContext({ startupVolumeName: 'Macintosh HD' }),
      expected: 'confirm',
      targetKind: 'personal_folder',
      folders: ['/Volumes/Backup'],
    },
    {
      name: 'recursive command with home-level glob is a computer search',
      command: 'find ~/* -name x',
      expected: 'confirm',
      targetKind: 'computer_search',
    },
    {
      name: 'recursive command with /Users/<user>/* glob is a computer search',
      command: `ls -R ${HOME}/*`,
      expected: 'confirm',
      targetKind: 'computer_search',
    },
    {
      name: '~/Library/* is a computer search, even non-recursive',
      command: 'ls ~/Library/*',
      expected: 'confirm',
      targetKind: 'computer_search',
    },
    {
      name: 'recursive copy of a plain home subtree no longer asks',
      command: 'cp -r ~/a ~/b',
      expected: 'allow',
    },
    {
      name: 'rm -r of a plain home subtree no longer asks here',
      command: 'rm -r ~/some/dir',
      expected: 'allow',
    },
    {
      name: 'tar archiving home itself asks as a computer search',
      command: 'tar czf backup.tgz ~',
      expected: 'confirm',
      targetKind: 'computer_search',
    },
    {
      name: 'tar -f archiving a plain home subtree no longer asks',
      command: 'tar -cf backup.tgz ~/project',
      expected: 'allow',
    },
    {
      name: 'zip -r from a plain home subtree no longer asks',
      command: 'zip -r out.zip ~/a',
      expected: 'allow',
    },
    {
      name: 'ditto between plain home subtrees no longer asks',
      command: 'ditto ~/a ~/b',
      expected: 'allow',
    },
    {
      name: 'rsync -a sourced in a personal folder confirms',
      command: 'rsync -a ~/Downloads/ ~/backup/',
      expected: 'confirm',
      targetKind: 'personal_folder',
      folders: ['~/Downloads'],
    },
    {
      name: 'rsync -a from a plain home subtree no longer asks',
      command: 'rsync -a ~/project/ ~/backup/',
      expected: 'allow',
    },
    {
      name: 'cp -r of a build output outside the session stays allowed',
      command: 'cp -r ~/project/dist /tmp/x',
      expected: 'allow',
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
      targetKind: 'personal_folder',
      folders: ['~/Documents'],
    },
    {
      name: 'ls /Volumes lists mount names and is allowed',
      command: 'ls /Volumes',
      expected: 'allow',
    },
  ]);

  it('LAS-25: session cd ~ then find . is a home sweep', () => {
    const ctx = baseContext({ lastCdTarget: '~' });
    const result = classifyBashCommand('find . -name x', ctx);
    expectTarget(result, 'computer_search');
  });

  it('LAS-25 variant: cd ~ earlier in the same command', () => {
    const result = classifyBashCommand('cd ~ && find . -name x', baseContext());
    expectTarget(result, 'computer_search');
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
      targetKind: 'personal_folder',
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
      targetKind: 'personal_folder',
      folders: ['~/Documents'],
    },
    {
      name: 'Claude-style Read with file_path',
      toolName: 'Read',
      input: { file_path: '~/Documents/a.md' },
      expected: 'confirm',
      targetKind: 'personal_folder',
      folders: ['~/Documents'],
    },
    {
      name: 'Pi-style read inside a container asks for that app',
      toolName: 'Read',
      input: { path: '~/Library/Containers/com.tencent.xinWeChat/Data/x.txt' },
      expected: 'confirm',
      targetKind: 'app_folder',
      label: '微信',
    },
    {
      name: 'Claude-style read inside a container asks for that app',
      toolName: 'Read',
      input: { file_path: '~/Library/Containers/com.tencent.xinWeChat/Data/x.txt' },
      expected: 'confirm',
      targetKind: 'app_folder',
      label: '微信',
    },
    {
      name: 'Write with file_path into Mail asks',
      toolName: 'Write',
      input: { file_path: '~/Library/Mail/x.emlx' },
      expected: 'confirm',
      targetKind: 'app_folder',
      label: '邮件',
    },
    {
      name: 'Ls with path',
      toolName: 'Ls',
      input: { path: '~/Desktop' },
      expected: 'confirm',
      targetKind: 'personal_folder',
      folders: ['~/Desktop'],
    },
    {
      name: 'Grep with path',
      toolName: 'Grep',
      input: { path: '~/Downloads' },
      expected: 'confirm',
      targetKind: 'personal_folder',
      folders: ['~/Downloads'],
    },
    {
      name: 'Find with path',
      toolName: 'Find',
      input: { path: '~/Downloads' },
      expected: 'confirm',
      targetKind: 'personal_folder',
      folders: ['~/Downloads'],
    },
    {
      name: 'Glob with path',
      toolName: 'Glob',
      input: { path: '~/Downloads' },
      expected: 'confirm',
      targetKind: 'personal_folder',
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
      targetKind: 'personal_folder',
      folders: ['~/Documents'],
    },
    {
      name: 'call_llm attachment on Desktop',
      toolName: 'mcp__session__call_llm',
      input: { prompt: 'summarize', attachments: ['~/Desktop/report.pdf'] },
      expected: 'confirm',
      targetKind: 'personal_folder',
      folders: ['~/Desktop'],
    },
    {
      name: 'spawn_session workingDirectory Downloads',
      toolName: 'spawn_session',
      input: { workingDirectory: '~/Downloads' },
      expected: 'confirm',
      targetKind: 'personal_folder',
      folders: ['~/Downloads'],
    },
    {
      name: 'spawn_session workingDirectory ~ (home listing level) is allowed',
      toolName: 'spawn_session',
      input: { workingDirectory: '~' },
      expected: 'allow',
    },
    {
      name: 'spawn_session attachment in a cloud drive asks for that drive',
      toolName: 'mcp__session__spawn_session',
      input: { attachments: [{ path: '~/Library/CloudStorage/Drive/file' }] },
      expected: 'confirm',
      targetKind: 'app_folder',
      label: 'Drive',
    },
    {
      name: 'send_agent_message attachment',
      toolName: 'send_agent_message',
      input: { sessionId: 's2', message: 'hi', attachments: [{ path: '~/Downloads/x.zip' }] },
      expected: 'confirm',
      targetKind: 'personal_folder',
      folders: ['~/Downloads'],
    },
    {
      name: 'install_project_skill sourcePath',
      toolName: 'install_project_skill',
      input: { sourcePath: '~/Downloads/skill.zip' },
      expected: 'confirm',
      targetKind: 'personal_folder',
      folders: ['~/Downloads'],
    },
    {
      name: 'inspect_project_skill sourcePath in a container asks',
      toolName: 'inspect_project_skill',
      input: { sourcePath: '~/Library/Containers/com.app/skill' },
      expected: 'confirm',
      targetKind: 'app_folder',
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
    expect(result.target?.kind).toBe('personal_folder');
    expect([...(result.folders ?? [])].sort()).toEqual(['~/Desktop', '~/Documents'].sort());
  });

  it('an app folder dominates a personal folder across multiple paths', () => {
    const result = classifyBashCommand(`cat ~/Library/Mail/x ~/Downloads/y`, baseContext());
    expectTarget(result, 'app_folder');
  });

  it('a computer search dominates everything', () => {
    const result = classifyBashCommand('find ~/Library/CloudStorage ~/Desktop', baseContext());
    expectTarget(result, 'computer_search');
  });
});

// ============================================================
// 9. Structural designation (rule 01 / LAS-06)
// ============================================================

describe('structural designation', () => {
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

  it('a working directory equal to home never designates the home territory', () => {
    const ctx = baseContext({ workingDirectory: '~' });
    const result = classifyBashCommand('find ~ -name x', ctx);
    expectTarget(result, 'computer_search');
    const downloads = classifyLocalToolCall('Read', { path: '~/Downloads/a.pdf' }, ctx);
    expect(downloads.action).toBe('confirm');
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

  it('a designation equal to home or above is ignored', () => {
    const result = classifyBashCommand('find ~ -name x', baseContext({ designatedPaths: ['~'] }));
    expectTarget(result, 'computer_search');
  });
});

// ============================================================
// 9b. Literal designation from recent user messages (POO-425)
// ============================================================

describe('literal designation from recent user messages (POO-425)', () => {
  const WECHAT_CONTAINER = '~/Library/Containers/com.tencent.xinWeChat';
  const CONTAINER_TARGET = `${WECHAT_CONTAINER}/Data/x.txt`;

  it('a message that spells an app folder allows reads inside it', () => {
    const ctx = baseContext({ recentUserMessages: ['看看这个文件夹 ~/Library/Containers/com.tencent.xinWeChat 里的聊天记录'] });
    const result = classifyLocalToolCall('Read', { path: CONTAINER_TARGET }, ctx);
    expect(result.action).toBe('allow');
  });

  it('the designation covers the container through a Claude file_path too', () => {
    const ctx = baseContext({ recentUserMessages: [`文件在 ${WECHAT_CONTAINER}/Data/x.txt`] });
    const result = classifyLocalToolCall('Read', { file_path: CONTAINER_TARGET }, ctx);
    expect(result.action).toBe('allow');
  });

  it('a message that only writes ~ never designates', () => {
    const ctx = baseContext({ recentUserMessages: ['~', '帮我找一下文件'] });
    const container = classifyLocalToolCall('Read', { path: CONTAINER_TARGET }, ctx);
    expect(container.action).toBe('confirm');
    expect(container.target?.kind).toBe('app_folder');
    const homeSweep = classifyBashCommand('find ~ -name x', ctx);
    expectTarget(homeSweep, 'computer_search');
    const downloads = classifyBashCommand('ls ~/Downloads', ctx);
    expect(downloads.action).toBe('confirm');
  });

  it('a literally named other project is allowed', () => {
    const ctx = baseContext({
      projectLocalDir: OWN_PROJECT_DIR,
      recentUserMessages: [`看下 ${HOME}/Polo/项目文件/其他空间/其他项目 的报告`],
    });
    const result = classifyBashCommand(`cat ${HOME}/Polo/项目文件/其他空间/其他项目/notes.md`, ctx);
    expect(result.action).toBe('allow');
  });

  it('literal words never free a whole-machine sweep', () => {
    const ctx = baseContext({ recentUserMessages: ['看看 ~/Library 里有什么'] });
    const result = classifyBashCommand('find ~/Library -name x', ctx);
    expectTarget(result, 'computer_search');
  });

  it('Windows backslash spellings designate (platform seam)', () => {
    const user = basename(HOME);
    const ctx = baseContext({
      platform: 'win32',
      recentUserMessages: [`资料都在 C:\\Users\\${user}\\Documents\\WeChat Files 目录里`],
    });
    const result = classifyLocalToolCall('Read', { path: '~\\Documents\\WeChat Files\\x.db' }, ctx);
    expect(result.action).toBe('allow');
  });

  it('a caller-held designationCache is reused across calls', () => {
    const cache = prepareContext({ platform: 'darwin', home: HOME, texts: [], structuralRoots: [] });
    const ctx = baseContext({
      recentUserMessages: [`聊天记录在 ${WECHAT_CONTAINER}/Data 目录`],
      designationCache: cache,
    });
    expect(classifyLocalToolCall('Read', { path: `${WECHAT_CONTAINER}/Data/x.txt` }, ctx).action).toBe('allow');
    expect(classifyLocalToolCall('Read', { path: `${WECHAT_CONTAINER}/Data/y.txt` }, ctx).action).toBe('allow');
    expect(cache.textMemo.size).toBeGreaterThan(0);
  });
});

// ============================================================
// 9c. Remembered grant locations (POO-425)
// ============================================================

describe('remembered grant locations (POO-425)', () => {
  it('a remembered app folder root allows reads under it', () => {
    const root = join(HOME, 'Library', 'Containers', 'com.foo');
    const ctx = baseContext({ rememberedLocations: [root] });
    expect(classifyBashCommand(`ls ${root}`, ctx).action).toBe('allow');
    expect(classifyBashCommand(`cat ${root}/Data/x.db`, ctx).action).toBe('allow');
    // A different container still asks.
    const other = classifyBashCommand('ls ~/Library/Containers/com.bar', ctx);
    expect(other.action).toBe('confirm');
    expect(other.target?.kind).toBe('app_folder');
  });

  it('a remembered other project allows access under it', () => {
    const other = join(HOME, 'Polo', '项目文件', '其他空间', '其他项目');
    const ctx = baseContext({ projectLocalDir: OWN_PROJECT_DIR, rememberedLocations: [other] });
    expect(classifyBashCommand(`cat ${other}/notes.md`, ctx).action).toBe('allow');
    const sweep = classifyBashCommand(`find ${HOME}/Polo/项目文件 -name x`, ctx);
    expectTarget(sweep, 'computer_search');
  });

  it('remembered locations never free a computer search', () => {
    const ctx = baseContext({ rememberedLocations: [HOME, join(HOME, 'Library')] });
    const library = classifyBashCommand('find ~/Library -name x', ctx);
    expectTarget(library, 'computer_search');
    const homeSweep = classifyBashCommand('find ~ -name x', ctx);
    expectTarget(homeSweep, 'computer_search');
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
    expect(['allow', 'confirm']).toContain(loop.action);
  });

  it('deep wrapper nesting does not blow up', () => {
    const inner = 'bash -c ' + JSON.stringify('ls ~/Downloads');
    const nested = 'bash -c ' + JSON.stringify(inner);
    const result = classifyBashCommand(nested, baseContext());
    expect(['allow', 'confirm']).toContain(result.action);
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
  it('asks for a literal app-data path', () => {
    const result = classifyScriptText(`const dir = '~/Library/Containers';`, baseContext());
    expectTarget(result, 'app_folder');
  });

  it('confirms a literal personal-folder path', () => {
    const result = classifyScriptText(`await fsp.readdir('~/Downloads');`, baseContext());
    expect(result.action).toBe('confirm');
    expect(result.folders).toEqual(['~/Downloads']);
  });

  it('asks as a computer search for recursive home traversal after variable expansion', () => {
    const result = classifyScriptText(`execSync(\`find $HOME -name x\`);`, baseContext());
    expectTarget(result, 'computer_search');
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
// 15. Guidance wording (POO-425)
// ============================================================

describe('LOCAL_ACCESS_GUIDANCE wording (POO-425)', () => {
  const FORBIDDEN = [/ask the user to attach/i, /paste its full path/i, /put the full path/i];

  it('no guidance tells the model to ask for attachments or pasted paths', () => {
    for (const value of Object.values(LOCAL_ACCESS_GUIDANCE)) {
      const text = typeof value === 'string' ? value : (value as (a: string, b?: string) => string)('某位置', '操作数');
      // A prohibition ("Do not ask the user to attach …") IS the rule, not a
      // violation: only affirmative sentences are checked against the list.
      const affirmative = text
        .split(/(?<=[.!?])\s+/)
        .filter((sentence) => !/^(do not|never)\b/i.test(sentence))
        .join(' ');
      for (const pattern of FORBIDDEN) {
        expect(affirmative).not.toMatch(pattern);
      }
    }
  });

  it('denials point the model at asking WHERE the file is', () => {
    expect(LOCAL_ACCESS_GUIDANCE.requestDenied('某位置')).toContain('ask the user where the file probably is');
    expect(LOCAL_ACCESS_GUIDANCE.requestDenied('某位置')).toContain('Do not ask the user to attach or drag the file');
    expect(LOCAL_ACCESS_GUIDANCE.requestDenied('某位置')).toContain('Do not access');
  });

  it('unattended refusals say to continue without it', () => {
    expect(LOCAL_ACCESS_GUIDANCE.unattendedRequest('某位置')).toContain('Do not retry and do not work around it');
    expect(LOCAL_ACCESS_GUIDANCE.unattendedRequest('某位置')).toContain('say what was skipped');
  });
});

// ============================================================
// 16. POO-375: sed/awk script-first operands
//
// The real incident (polo v0.65.0): `sed -n '10487,10510p' /tmp/shwg.txt`
// in a project session was classified as other-project because the
// line-range script was read as a bare operand and resolved against the
// session's last `cd` into a fake path under ~/Polo/项目文件. The
// dispatch's LAS-01..08 ids below are the POO-375 card's numbering (they
// intentionally differ from the POO-365 ids used above).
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

  it("POO-375 LAS-02: sed -n '10,20p' relative.txt still classifies via the bases → other-project confirm", () => {
    const result = classifyBashCommand("sed -n '10,20p' relative.txt", baseContext({ lastCdTarget: otherProjectDir }));
    expectTarget(result, 'other_project');
    expect(result.target?.project).toBe('另一个项目');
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
    expectTarget(result, 'other_project');
  });

  it("POO-375 LAS-05: awk '/x/ {print}' /tmp/x.txt → allow", () => {
    const result = classifyBashCommand("awk '/x/ {print}' /tmp/x.txt", ownProjectCtx);
    expect(result.action).toBe('allow');
  });

  it('POO-375 LAS-05 variant: gawk with flags and a relative file operand still classifies', () => {
    const result = classifyBashCommand("gawk -F, 'NR>1 {print $2}' file.txt", baseContext({ lastCdTarget: otherProjectDir }));
    expectTarget(result, 'other_project');
  });

  it('POO-375: awk -v consumes the assignment, the file operand confirms', () => {
    const result = classifyBashCommand("awk -v x=1 '{print}' ~/Downloads/x.txt", baseContext());
    expect(result.action).toBe('confirm');
    expect(result.folders).toEqual(['~/Downloads']);
  });

  it('POO-375: the line-range script is never an operand, but the file operand still classifies', () => {
    // Only the SCRIPT is exempt; `file.txt` is a genuine operand and its
    // resolution against a neighbor-project base asks (LAS-02 semantics).
    const result = classifyBashCommand("sed -n '10487,10510p' file.txt", baseContext({ lastCdTarget: otherProjectDir }));
    expectTarget(result, 'other_project');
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

  it('POO-375 P1 (review): sed -i against another project still asks', () => {
    const result = classifyBashCommand("sed -i 's/a/b/' ~/Polo/项目文件/其他空间/其他项目/x.md", ownProjectCtx);
    expectTarget(result, 'other_project');
  });

  it('POO-375 P1 (review): sed -i -e script form leaves the /tmp operand alone → allow', () => {
    // `-i` must not swallow `-e`: otherwise the script text becomes a bare
    // operand and joins the non-own cd base into a fake path (ask).
    const result = classifyBashCommand("sed -i -e 's/x/y/' /tmp/ok.txt", baseContext({ lastCdTarget: otherProjectDir }));
    expect(result.action).toBe('allow');
  });

  it("POO-375 P1 (review): sed -i '' BSD separated suffix consumes the empty string → allow", () => {
    // Pins the empty-suffix special case, BUNDLED spelling included: without
    // it the empty string falls to the operand scan, reads as the script,
    // and the script text joins the non-own cd base into a fake path (ask).
    const ctx = baseContext({ lastCdTarget: otherProjectDir });
    expect(classifyBashCommand("sed -i '' 's/x/y/' /tmp/ok.txt", ctx).action).toBe('allow');
    expect(classifyBashCommand("sed -ni '' 's/x/y/' /tmp/ok.txt", ctx).action).toBe('allow');
  });

  it('POO-375 P2 (review): awk -l library flag consumes its value, /tmp operand allows', () => {
    // Pins `l` in the awk valueFlags: without it `lib` reads as the script
    // and the program text joins the non-own cd base into a fake path (ask).
    const result = classifyBashCommand("awk -l lib '{print}' /tmp/ok.txt", baseContext({ lastCdTarget: otherProjectDir }));
    expect(result.action).toBe('allow');
  });

  // ---- POO-375 review P2: awk `-F` consumes only the separated form ----

  it('POO-375 P2 (review): awk -F , separated form keeps the /tmp operand → allow', () => {
    // Before the fix the stray bare `,` read as the script and the program
    // text became an operand that joined the non-own cd base (ask).
    const result = classifyBashCommand("awk -F , '{print $1}' /tmp/ok.txt", baseContext({ lastCdTarget: otherProjectDir }));
    expect(result.action).toBe('allow');
  });
});

describe('POO-375: own-territory precedence', () => {
  const ownProjectCtx = baseContext({ projectLocalDir: OWN_PROJECT_DIR });

  it('POO-375 LAS-07: a candidate inside the own project dir is never other-project', () => {
    expect(classifyBashCommand(`cat ${OWN_PROJECT_DIR}/notes.md`, ownProjectCtx).action).toBe('allow');
    expect(classifySinglePath(`${OWN_PROJECT_DIR}/notes.md`, ownProjectCtx).action).toBe('allow');
    // A relative candidate resolving onto the own project dir base.
    const relative = classifyBashCommand('cat notes.md', baseContext({ projectLocalDir: OWN_PROJECT_DIR, lastCdTarget: OWN_PROJECT_DIR }));
    expect(relative.action).toBe('allow');
  });

  it('POO-375 LAS-04: reading another project still asks (isolation intact)', () => {
    const result = classifyBashCommand(`cat ${HOME}/Polo/项目文件/其他空间/其他项目/x.md`, ownProjectCtx);
    expectTarget(result, 'other_project');
  });

  it('POO-375 LAS-04 (review): a sibling project of the SAME space still asks against the own project dir', () => {
    // Isolation is per-PROJECT, not per space root: with the session's own
    // project dir assigned, ANOTHER PROJECT of the same space stays
    // other-territory — loosening the rule to the whole space must turn this
    // red (the cross-space neighbor is pinned by LAS-04 above).
    const result = classifyBashCommand(`cat ${HOME}/Polo/项目文件/花火空间/另一个项目/x.md`, baseContext({ projectLocalDir: OWN_PROJECT_DIR }));
    expectTarget(result, 'other_project');
  });
});

describe('LOCAL_PROJECT_FILES_ROOT export stays stable', () => {
  it('keeps the canonical root', () => {
    expect(LOCAL_PROJECT_FILES_ROOT).toBe('~/Polo/项目文件');
  });
});

// ============================================================
// POO-425 review r3 高: locationTargets — EVERY restricted
// app_folder / other_project target of the call, not only the
// strictest kind's group (the mixed-kind command leak).
// ============================================================

describe('locationTargets: all restricted locations of one call (review r3 高)', () => {
  const MAIL_ROOT = normalizeAccessPath('~/Library/Mail');
  const MESSAGES_ROOT = normalizeAccessPath('~/Library/Messages');
  const OTHER_A = `${HOME}/Polo/项目文件/空间甲/预算项目`;
  const OTHER_B = `${HOME}/Polo/项目文件/空间乙/别的项目`;

  it('app-folder-only input lists every app, deduped by folded root, primary kind first', () => {
    const result = classifyBashCommand(`ls "${MAIL_ROOT}/V9" "${MAIL_ROOT}" "${MESSAGES_ROOT}"`, baseContext());
    expect(result.action).toBe('confirm');
    expect(result.target?.kind).toBe('app_folder');
    // `~/Library/Mail/V9` and `~/Library/Mail` fold onto ONE grant root.
    expect(result.locationTargets?.map((t) => t.root)).toEqual([MAIL_ROOT, MESSAGES_ROOT]);
    // The same-kind group keeps its EXISTING semantics — the raw per-operand
    // list, NOT deduped (its consumers rely on that shape).
    expect(result.sameKindTargets?.map((t) => t.root)).toEqual([MAIL_ROOT, MAIL_ROOT, MESSAGES_ROOT]);
  });

  it('other-project-only input lists every project', () => {
    const result = classifyBashCommand(`cat "${OTHER_A}/notes.md" "${OTHER_B}/readme.md"`, baseContext());
    expect(result.action).toBe('confirm');
    expect(result.target?.kind).toBe('other_project');
    expect(result.locationTargets?.map((t) => t.root)).toEqual([OTHER_A, OTHER_B]);
    expect(result.sameKindTargets?.map((t) => t.root)).toEqual([OTHER_A, OTHER_B]);
  });

  it('mixed kinds: sameKindTargets keeps ONLY the strictest kind, locationTargets carries both — primary first', () => {
    const result = classifyBashCommand(`diff -rq "${MAIL_ROOT}" "${OTHER_B}"`, baseContext());
    expect(result.action).toBe('confirm');
    expect(result.target?.kind).toBe('app_folder');
    // 现有语义不变：同组只剩最严一类（app_folder），other_project 被丢弃。
    expect(result.sameKindTargets?.map((t) => t.kind)).toEqual(['app_folder']);
    // 新字段：主类别在前、另一类在后 — the pipeline decides memory per root.
    expect(result.locationTargets?.map((t) => t.kind)).toEqual(['app_folder', 'other_project']);
    expect(result.locationTargets?.map((t) => t.root)).toEqual([MAIL_ROOT, OTHER_B]);
  });

  it('mixed kinds with the other project written first keep primary-kind-first order', () => {
    const result = classifyBashCommand(`diff -rq "${OTHER_B}" "${MAIL_ROOT}"`, baseContext());
    expect(result.action).toBe('confirm');
    expect(result.target?.kind).toBe('app_folder');
    expect(result.locationTargets?.map((t) => t.kind)).toEqual(['app_folder', 'other_project']);
  });

  it('computer_search results carry no locationTargets (搜盘卡优先、不吃任何记忆)', () => {
    const result = classifyBashCommand('mdfind -name report.pdf', baseContext());
    expect(result.action).toBe('confirm');
    expect(result.target?.kind).toBe('computer_search');
    expect(result.locationTargets).toBeUndefined();
  });

  it('allow results carry no locationTargets', () => {
    const result = classifyBashCommand(`cat ${SESSION_DIR}/x.txt`, baseContext());
    expect(result.action).toBe('allow');
    expect(result.locationTargets).toBeUndefined();
  });
});

// ============================================================
// POO-425 review r3 中: commandLeavesForLocationMemory — the deep
// parse behind the delete/move-class decision (bash -c strings,
// heredoc bodies, $(…)/backticks, xargs payloads, find -exec/-delete).
// ============================================================

describe('commandLeavesForLocationMemory: deep parse surfaces hidden delete heads (review r3 中)', () => {
  const leafHeads = (command: string): string[] =>
    commandLeavesForLocationMemory(command).leaves.map((leaf) => {
      const segs = leaf.name.replace(/\\/g, '/').split('/');
      return (segs[segs.length - 1] ?? leaf.name).toLowerCase();
    });

  it('bash -c "rm -rf …" surfaces the inner rm leaf', () => {
    const { leaves, unparseable } = commandLeavesForLocationMemory('bash -c "rm -rf ~/Library/Mail/x"');
    expect(unparseable).toBe(false);
    expect(leafHeads('bash -c "rm -rf ~/Library/Mail/x"')).toContain('rm');
    expect(leaves.some((l) => l.name.toLowerCase() === 'rm')).toBe(true);
  });

  it("sh -c 'rm -rf …' surfaces the inner rm leaf", () => {
    expect(leafHeads("sh -c 'rm -rf ~/Library/Mail/x'")).toContain('rm');
  });

  it('heredoc-fed shell bodies are parsed: bash <<EOF with rm surfaces rm', () => {
    const command = "bash <<'EOF'\nrm -rf ~/Library/Mail/x\nEOF";
    const { leaves, unparseable } = commandLeavesForLocationMemory(command);
    expect(unparseable).toBe(false);
    expect(leafHeads(command)).toContain('rm');
    expect(leaves.length).toBeGreaterThan(0);
  });

  it('command substitution: echo $(rm -rf …) surfaces the inner rm leaf', () => {
    expect(leafHeads('echo $(rm -rf ~/Library/Mail/x)')).toContain('rm');
  });

  it('backtick substitution surfaces the inner rm leaf', () => {
    expect(leafHeads('echo `rm -rf ~/Library/Mail/x`')).toContain('rm');
  });

  it('xargs payload surfaces the rm leaf', () => {
    expect(leafHeads('find ~/Library/Mail -name "*.log" | xargs rm -rf')).toContain('rm');
  });

  it('find -delete keeps the find leaf (the delete predicate rides its args)', () => {
    const command = "find ~/Library/Mail -name '*.eml' -delete";
    const { leaves, unparseable } = commandLeavesForLocationMemory(command);
    expect(unparseable).toBe(false);
    expect(leafHeads(command)).toContain('find');
    const findLeaf = leaves.find((l) => l.name.toLowerCase() === 'find');
    expect(findLeaf?.args).toContain('-delete');
  });

  it('find -exec rm surfaces both the find leaf and the rm payload in its args', () => {
    const { leaves } = commandLeavesForLocationMemory('find ~/Library/Mail -name "*.tmp" -exec rm {} \\;');
    const findLeaf = leaves.find((l) => l.name.toLowerCase() === 'find');
    expect(findLeaf).toBeDefined();
    const execIdx = findLeaf?.args.indexOf('-exec') ?? -1;
    expect(execIdx).toBeGreaterThanOrEqual(0);
    expect((findLeaf?.args[execIdx + 1] ?? '').toLowerCase()).toBe('rm');
  });

  it('busybox rm stays a busybox leaf (head-level decision upstream)', () => {
    const { leaves, unparseable } = commandLeavesForLocationMemory('busybox rm -rf ~/Library/Mail/x');
    expect(unparseable).toBe(false);
    expect(leafHeads('busybox rm -rf ~/Library/Mail/x')).toContain('busybox');
    expect(leaves.some((l) => l.name.toLowerCase() === 'busybox')).toBe(true);
  });

  it('write redirects ride the leaf: cat /dev/null > x carries the > redirect', () => {
    const { leaves, unparseable } = commandLeavesForLocationMemory('cat /dev/null > ~/Library/Mail/x.txt');
    expect(unparseable).toBe(false);
    const catLeaf = leaves.find((l) => l.name.toLowerCase() === 'cat');
    expect(catLeaf?.redirects).toEqual([{ op: '>', file: '~/Library/Mail/x.txt' }]);
  });

  it('tee / sed -i stay their own leaves', () => {
    expect(leafHeads('tee ~/Library/Mail/x.txt')).toContain('tee');
    expect(leafHeads("sed -i '' -e 's/a/b/' ~/Library/Mail/x.txt")).toContain('sed');
  });

  it('keyword segments (if/for/while) report unparseable — 多问方向', () => {
    const { unparseable } = commandLeavesForLocationMemory('if [ -f ~/x ]; then rm -rf ~/x; fi');
    expect(unparseable).toBe(true);
  });

  it('plain reads parse cleanly with no unparseable flag', () => {
    const { leaves, unparseable } = commandLeavesForLocationMemory(`diff -rq ~/Library/Mail ~/Polo/项目文件/空间乙/别的项目`);
    expect(unparseable).toBe(false);
    expect(leafHeads('diff -rq ~/Library/Mail ~/Polo/项目文件/空间乙/别的项目')).toContain('diff');
    expect(leaves.length).toBe(1);
  });
});

// ============================================================
// POO-425 review r3 中: find with MULTIPLE starting points scans
// every root (`find A B -name y` used to see only A).
// ============================================================

describe('find multi-root traversal (review r3 高 复现面)', () => {
  const MAIL_ROOT = normalizeAccessPath('~/Library/Mail');
  const OTHER_B = `${HOME}/Polo/项目文件/空间乙/别的项目`;

  it('find A B -name y classifies BOTH roots', () => {
    const result = classifyBashCommand(`find "${MAIL_ROOT}" "${OTHER_B}" -name y`, baseContext());
    expect(result.action).toBe('confirm');
    expect(result.target?.kind).toBe('app_folder');
    expect(result.locationTargets?.map((t) => t.kind)).toEqual(['app_folder', 'other_project']);
  });

  it('single-root find keeps its shape', () => {
    const result = classifyBashCommand(`find "${MAIL_ROOT}" -name y`, baseContext());
    expect(result.action).toBe('confirm');
    expect(result.target?.kind).toBe('app_folder');
    expect(result.locationTargets?.map((t) => t.root)).toEqual([MAIL_ROOT]);
  });

  it('review r3-2 低: leading -H/-L/-X/-P traversal options precede BOTH roots', () => {
    for (const option of ['-H', '-L', '-X', '-P']) {
      const result = classifyBashCommand(`find ${option} "${MAIL_ROOT}" "${OTHER_B}" -name x`, baseContext());
      expect(result.action).toBe('confirm');
      expect(result.locationTargets?.map((t) => t.kind)).toEqual(['app_folder', 'other_project']);
    }
  });
});

// ============================================================
// POO-425 review r3-2 高-R1: strictestResult (top-level command vs
// each heredoc body's result) must merge locationTargets — the
// strictest-kind winner used to swallow the other side's targets.
// ============================================================

describe('heredoc merge keeps every location target (review r3-2 高-R1)', () => {
  const WECHAT_DATA = `${HOME}/Library/Containers/com.tencent.xinWeChat/Data`;
  const WECHAT_ROOT = normalizeAccessPath('~/Library/Containers/com.tencent.xinWeChat');
  const MAIL_ROOT = normalizeAccessPath('~/Library/Mail');
  const OTHER = `${HOME}/Polo/项目文件/空间乙/别的项目`;

  it('top-level app + heredoc other project: locationTargets carries BOTH, primary kind first', () => {
    const result = classifyBashCommand(`ls ${WECHAT_DATA} && bash <<'EOF'\ncat "${OTHER}/报价.xlsx"\nEOF`, baseContext());
    expect(result.action).toBe('confirm');
    expect(result.target?.kind).toBe('app_folder');
    expect(result.locationTargets?.map((t) => t.kind)).toEqual(['app_folder', 'other_project']);
    expect(result.locationTargets?.map((t) => t.root)).toEqual([WECHAT_ROOT, OTHER]);
  });

  it('swapped direction (top other project + heredoc app) keeps the union, stricter kind first', () => {
    const result = classifyBashCommand(`cat "${OTHER}/报价.xlsx" && bash <<'EOF'\nls ${WECHAT_DATA}\nEOF`, baseContext());
    expect(result.action).toBe('confirm');
    expect(result.target?.kind).toBe('app_folder');
    expect(result.locationTargets?.map((t) => t.kind)).toEqual(['app_folder', 'other_project']);
    expect(result.locationTargets?.map((t) => t.root)).toEqual([WECHAT_ROOT, OTHER]);
  });

  it('sh-fed heredoc and TWO heredocs keep the union too', () => {
    const shBody = classifyBashCommand(`sh <<'EOF'\ncat "${OTHER}/报价.xlsx"\nEOF`, baseContext());
    expect(shBody.locationTargets?.map((t) => t.kind)).toEqual(['other_project']);

    const two = classifyBashCommand(
      `bash <<'EOF'\nls ${MAIL_ROOT}\nEOF\nsh <<'EOF'\ncat "${OTHER}/报价.xlsx"\nEOF`,
      baseContext(),
    );
    expect(two.locationTargets?.map((t) => t.kind)).toEqual(['app_folder', 'other_project']);
    expect(two.locationTargets?.map((t) => t.root)).toEqual([MAIL_ROOT, OTHER]);
  });

  it('same-kind cousins merge into sameKindTargets across the heredoc body', () => {
    const result = classifyBashCommand(`ls ${MAIL_ROOT} && bash <<'EOF'\nls ${normalizeAccessPath('~/Library/Messages')}\nEOF`, baseContext());
    expect(result.action).toBe('confirm');
    expect(result.target?.kind).toBe('app_folder');
    expect(result.sameKindTargets?.map((t) => t.root)).toEqual([MAIL_ROOT, normalizeAccessPath('~/Library/Messages')]);
    expect(result.locationTargets?.map((t) => t.root)).toEqual([MAIL_ROOT, normalizeAccessPath('~/Library/Messages')]);
  });

  it('newline-separated commands keep both targets in ONE pass (pinned)', () => {
    const result = classifyBashCommand(`ls ${WECHAT_DATA}\ncat "${OTHER}/报价.xlsx"`, baseContext());
    expect(result.locationTargets?.map((t) => t.kind)).toEqual(['app_folder', 'other_project']);
  });
});

// ============================================================
// POO-425 review r3-2 高-R2: wrapper words + `bash -c '…'` — the
// payload must survive the wrapper strip (the dequoted -c value used
// to be split on spaces and only its first word was classified).
// ============================================================

describe('wrapper + bash -c keeps the script payload (review r3-2 高-R2)', () => {
  const MAIL_ROOT = normalizeAccessPath('~/Library/Mail');
  const OTHER = `${HOME}/Polo/项目文件/空间乙/别的项目`;

  it.each([
    ['time', `time bash -c 'cat ${MAIL_ROOT}/a'`, 'app_folder'],
    ['nohup', `nohup bash -c 'cat ${MAIL_ROOT}/a'`, 'app_folder'],
    ['env', `env bash -c "cat \\"${OTHER}/x.md\\""`, 'other_project'],
    ['timeout', `timeout 10 bash -c 'cat ${MAIL_ROOT}/a'`, 'app_folder'],
    ['nice', `nice bash -c 'cat ${MAIL_ROOT}/a'`, 'app_folder'],
    ['setsid', `setsid bash -c 'cat ${MAIL_ROOT}/a'`, 'app_folder'],
    ['arch', `arch bash -c 'cat ${MAIL_ROOT}/a'`, 'app_folder'],
    ['command', `command bash -c 'cat ${MAIL_ROOT}/a'`, 'app_folder'],
  ])('%s-wrapped bash -c classifies the whole script operand', (_name, command, kind) => {
    const result = classifyBashCommand(command, baseContext());
    expect(result.action).toBe('confirm');
    expect(result.target?.kind).toBe(kind as LocalAccessTarget['kind']);
  });

  it('a delete payload under a wrapper surfaces its rm leaf', () => {
    const { leaves, unparseable } = commandLeavesForLocationMemory(`nohup bash -c 'rm -rf ${MAIL_ROOT}/V9'`);
    expect(unparseable).toBe(false);
    expect(leaves.some((l) => l.name.toLowerCase() === 'rm')).toBe(true);
  });

  it('multi-word payloads stay one -c value: `time bash -c "cat a b"` scans both operands', () => {
    const result = classifyBashCommand(`time bash -c 'cat "${MAIL_ROOT}/a" "${MAIL_ROOT}/b"'`, baseContext());
    expect(result.action).toBe('confirm');
    expect(result.target?.kind).toBe('app_folder');
  });
});

// ============================================================
// POO-425 review r3-2 中-R1: xargs ATTACHED value flags (-I{}, -n1,
// -P4, -s200) used to swallow the NEXT word — usually the payload
// command (rm).
// ============================================================

describe('xargs attached value flags keep the payload (review r3-2 中-R1)', () => {
  const MAIL_ROOT = normalizeAccessPath('~/Library/Mail');

  it.each([
    ['xargs -I{}', `find ${MAIL_ROOT} -name '*.log' | xargs -I{} rm -rf {}`],
    ['xargs -0 -n1', `find ${MAIL_ROOT} -name '*.log' | xargs -0 -n1 rm`],
    ['xargs -P4', `find ${MAIL_ROOT} -name '*.log' | xargs -P4 rm`],
  ])('%s keeps its rm leaf', (_name, command) => {
    const { leaves, unparseable } = commandLeavesForLocationMemory(command);
    expect(unparseable).toBe(false);
    expect(leaves.some((l) => l.name.toLowerCase() === 'rm')).toBe(true);
  });

  it('separated value flags still consume their value (-I {})', () => {
    const { leaves } = commandLeavesForLocationMemory(`find ${MAIL_ROOT} -name '*.log' | xargs -I {} rm -rf {}`);
    expect(leaves.some((l) => l.name.toLowerCase() === 'rm')).toBe(true);
  });

  // ----------------------------------------------------------
  // review r3-2 中-R1 补（r3c）：簇合旗标 + 分开的值、长选项 + 分开的
  // 值 — 值词后面紧跟的载荷命令（往往是 rm）必须保留在 leaves 里。
  // ----------------------------------------------------------

  it.each([
    ['xargs -rn 1', `find ${MAIL_ROOT} -name '*.log' | xargs -rn 1 rm`],
    ['xargs -0n 1', `find ${MAIL_ROOT} -name '*.log' | xargs -0n 1 rm`],
    ['xargs -tn 1', `find ${MAIL_ROOT} -name '*.log' | xargs -tn 1 rm`],
    ['xargs -rI {}', `find ${MAIL_ROOT} -name '*.log' | xargs -rI {} rm -rf {}`],
    ['xargs -0I {}', `find ${MAIL_ROOT} -name '*.log' | xargs -0I {} rm -rf {}`],
    ['xargs -0P 4', `find ${MAIL_ROOT} -name '*.log' | xargs -0P 4 rm`],
    ['xargs -rs 200', `find ${MAIL_ROOT} -name '*.log' | xargs -rs 200 rm`],
  ])('%s (cluster, separated value) keeps its rm leaf', (_name, command) => {
    const { leaves, unparseable } = commandLeavesForLocationMemory(command);
    expect(unparseable).toBe(false);
    expect(leaves.some((l) => l.name.toLowerCase() === 'rm')).toBe(true);
  });

  it.each([
    ['xargs --max-args 1', `find ${MAIL_ROOT} -name '*.log' | xargs --max-args 1 rm`],
    ['xargs --max-procs 4', `find ${MAIL_ROOT} -name '*.log' | xargs --max-procs 4 rm`],
    ['xargs --max-lines 1', `find ${MAIL_ROOT} -name '*.log' | xargs --max-lines 1 rm`],
    ['xargs --max-chars 200', `find ${MAIL_ROOT} -name '*.log' | xargs --max-chars 200 rm`],
    ['xargs --size 200', `find ${MAIL_ROOT} -name '*.log' | xargs --size 200 rm`],
  ])('%s (long option, separated value) keeps its rm leaf', (_name, command) => {
    const { leaves, unparseable } = commandLeavesForLocationMemory(command);
    expect(unparseable).toBe(false);
    expect(leaves.some((l) => l.name.toLowerCase() === 'rm')).toBe(true);
  });

  it.each([
    // 既有已验证行为不回归：自含/无值形状的 rm 仍是载荷。
    ['xargs -0r', `find ${MAIL_ROOT} -name '*.log' | xargs -0r rm`],
    ['xargs -tr', `find ${MAIL_ROOT} -name '*.log' | xargs -tr rm`],
    ['xargs -0I{}', `find ${MAIL_ROOT} -name '*.log' | xargs -0I{} rm -rf {}`],
    ['xargs -d', `find ${MAIL_ROOT} -name '*.log' | xargs -0 -I{} rm -rf {}`],
  ])('%s (self-contained shapes) keeps its rm leaf', (_name, command) => {
    const { leaves, unparseable } = commandLeavesForLocationMemory(command);
    expect(unparseable).toBe(false);
    expect(leaves.some((l) => l.name.toLowerCase() === 'rm')).toBe(true);
  });

  it('long option with = stays self-contained (--max-args=1)', () => {
    const { leaves } = commandLeavesForLocationMemory(`find ${MAIL_ROOT} -name '*.log' | xargs --max-args=1 rm`);
    expect(leaves.some((l) => l.name.toLowerCase() === 'rm')).toBe(true);
  });
});

// ============================================================
// POO-425 review r3-2 低: a POSIX shell running a SCRIPT FILE keeps
// its leaf so the leaf-level memory check sees 「shell + script path」.
// ============================================================

describe('shell with a script FILE operand keeps its leaf (review r3-2 低)', () => {
  it('sh <script> keeps the sh leaf and the script operand scans', () => {
    const MAIL_ROOT = normalizeAccessPath('~/Library/Mail');
    const { leaves, unparseable } = commandLeavesForLocationMemory(`sh ${MAIL_ROOT}/clean.sh`);
    expect(unparseable).toBe(false);
    expect(leaves.some((l) => l.name.toLowerCase() === 'sh')).toBe(true);
    expect(classifyBashCommand(`sh ${MAIL_ROOT}/clean.sh`, baseContext()).action).toBe('confirm');
  });

  it('a bare stdin shell still drops out of the leaf list', () => {
    const { leaves } = commandLeavesForLocationMemory("bash <<'EOF'\ncat ~/x\nEOF");
    // The heredoc body's cat IS analyzed; the bare `bash` wrapper itself
    // must not turn the command into a delete-class verdict.
    expect(leaves.some((l) => l.name.toLowerCase() === 'cat')).toBe(true);
  });
});
