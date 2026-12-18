/**
 * POO-425 review round 1 (H2 / Q1 / L1 / L8): whole-computer-search coverage
 * and the literal-designation floor, exercised at the classifier level.
 *
 * H2① file SEARCH tools classify their `path` parameter recursively (a `path`
 * of `~` sweeps whole trees); H2② a heredoc feeding a POSIX shell's stdin is
 * scanned as a script; H2③ the recursive-tool profile table covers rclone,
 * 7z, hdiutil, restic, borg, ag/ack (fd/fdfind/tree were already covered).
 * Every profile addition is pinned against the 15 everyday benign commands
 * to prove the table does not over-ask. The designation cases pin the Q1
 * ruling (ancestor chain truncated at the location root) and the L1 fix
 * (isDesignated receives the same opts the context was prepared with).
 */
import { describe, it, expect } from 'bun:test';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  classifyBashCommand,
  classifyLocalToolCall,
  normalizeAccessPath,
  type LocalAccessScopeContext,
} from '../local-access-scope.ts';
import { prepareContext, isDesignated } from '../literal-designation.ts';

const HOME = homedir();
const SESSION_DIR = join(HOME, '.polo-ai', 'sessions', 'sess-las-wm');
const WORKSPACE_DIR = join(HOME, '.polo-ai', 'workspaces', 'ws-las-wm');

function baseContext(overrides: Partial<LocalAccessScopeContext> = {}): LocalAccessScopeContext {
  return { sessionDir: SESSION_DIR, workspaceDir: WORKSPACE_DIR, ...overrides };
}

function expectComputerSearch(result: { action: string; target?: { kind: string } }): void {
  expect(result.action).toBe('confirm');
  expect(result.target?.kind).toBe('computer_search');
}

// ============================================================
// H2① — file search tools classify `path` recursively
// ============================================================

describe('H2①: search tools classify their path parameter recursively', () => {
  const cases: Array<{ name: string; toolName: string; input: Record<string, unknown>; want: 'computer_search' | 'app_folder' | 'personal_folder' | 'allow'; label?: string }> = [
    { name: 'Grep over the whole home is a whole-machine search', toolName: 'Grep', input: { pattern: 'x', path: '~' }, want: 'computer_search' },
    { name: 'Find over the whole home is a whole-machine search', toolName: 'Find', input: { pattern: '*.pdf', path: '~' }, want: 'computer_search' },
    { name: 'Glob over the whole home is a whole-machine search', toolName: 'Glob', input: { pattern: '**/*.pdf', path: '~' }, want: 'computer_search' },
    { name: 'Glob over ~/Library is a whole-machine search', toolName: 'Glob', input: { pattern: '**/*.pdf', path: '~/Library' }, want: 'computer_search' },
    { name: 'Grep over a catalog parent is a whole-machine search', toolName: 'Grep', input: { pattern: 'x', path: '~/Library/Containers' }, want: 'computer_search' },
    {
      name: 'Grep inside ONE app container asks for that app (not the whole machine)',
      toolName: 'Grep',
      input: { pattern: 'x', path: '~/Library/Containers/com.apple.mail' },
      want: 'app_folder',
      label: '邮件',
    },
    {
      name: 'Glob over Documents stays a personal folder (accepted limitation)',
      toolName: 'Glob',
      input: { pattern: '*', path: '~/Documents' },
      want: 'personal_folder',
      label: '文稿',
    },
    { name: 'search tool without path stays untouched', toolName: 'Grep', input: { pattern: 'x' }, want: 'allow' },
    { name: 'search tool file_path stays non-recursive', toolName: 'Grep', input: { file_path: '~/x.txt' }, want: 'allow' },
    { name: 'ls stays non-recursive', toolName: 'Ls', input: { path: '~' }, want: 'allow' },
    { name: 'Read stays non-recursive', toolName: 'Read', input: { file_path: '~' }, want: 'allow' },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const result = classifyLocalToolCall(c.toolName, c.input, baseContext());
      if (c.want === 'allow') {
        expect(result.action).toBe('allow');
        return;
      }
      expect(result.action).toBe('confirm');
      expect(result.target?.kind).toBe(c.want);
      if (c.label) expect(result.target?.label).toBe(c.label);
    });
  }
});

// ============================================================
// H2② — heredoc bodies fed to a POSIX shell are scanned as scripts
// ============================================================

describe('H2②: heredoc-fed shells scan their body as a script', () => {
  it('a quoted heredoc feeding bash is scanned — find over home asks', () => {
    expectComputerSearch(classifyBashCommand("bash <<'EOF'\nfind ~ -name '*.pdf'\nEOF", baseContext()));
  });

  it('an unquoted heredoc feeding bash -s is scanned too', () => {
    expectComputerSearch(classifyBashCommand("bash -s <<EOF\nfind ~ -name '*.pdf'\nEOF", baseContext()));
  });

  it('a heredoc feeding sh is scanned', () => {
    expectComputerSearch(classifyBashCommand("sh <<EOF\nfind ~ -delete\nEOF", baseContext()));
  });

  it('a heredoc feeding a NON-shell command is not scanned', () => {
    expect(classifyBashCommand("cat <<'EOF'\nfind ~ -delete\nEOF", baseContext()).action).toBe('allow');
  });

  it('a heredoc body without whole-machine spellings stays allowed', () => {
    expect(classifyBashCommand("bash <<'EOF'\necho hello\nEOF", baseContext()).action).toBe('allow');
  });

  it('bash -c quoted scripts were already scanned (regression pin)', () => {
    expectComputerSearch(classifyBashCommand(`bash -c "find ~ -name '*.pdf'"`, baseContext()));
  });
});

// ============================================================
// review r2 中-3 — wrapper words share the command-head table: the whole
// wrapper catalog (timeout/setsid/ionice/watch/arch/flock/stdbuf …) must
// unwrap before classification, so a prefixed whole-home sweep still asks
// ============================================================

describe('review r2 中-3: wrapper-prefixed whole-machine sweeps ask', () => {
  it.each([
    ['timeout 10', 'timeout 10 find ~ -name x'],
    ['timeout over rg', 'timeout 10 rg -l secret ~'],
    ['timeout over mdfind', 'timeout 10 mdfind x'],
    ['timeout over rclone', 'timeout 10 rclone copy ~ remote:bk'],
    ['setsid', 'setsid find ~ -name x'],
    ['setsid -f', 'setsid -f find ~ -name x'],
    ['ionice -c3', 'ionice -c3 find ~ -name x'],
    ['watch -n 5', 'watch -n 5 find ~ -name x'],
    ['arch -arm64', 'arch -arm64 find ~ -name x'],
    ['flock lockfile', 'flock /tmp/lk find ~ -name x'],
    ['stdbuf -o0 (attached value)', 'stdbuf -o0 find ~ -name x'],
    ['stdbuf -oL (attached value)', 'stdbuf -oL find ~ -name x'],
    ['/usr/bin/env (full-path wrapper)', '/usr/bin/env find ~ -name x'],
  ])('%s + find over home asks as a whole-machine search', (_name, command) => {
    expectComputerSearch(classifyBashCommand(command, baseContext()));
  });

  it.each([
    ['timeout 10 npm test', 'timeout 10 npm test'],
    ['watch -n 5 git status', 'watch -n 5 git status'],
    ['flock /tmp/lk make build', 'flock /tmp/lk make build'],
    ['stdbuf -o0 ping -c1 example.com', 'stdbuf -o0 ping -c1 example.com'],
  ])('benign wrapped command stays allowed: %s', (_name, command) => {
    expect(classifyBashCommand(command, baseContext()).action).toBe('allow');
  });

  it('timeout over a personal-folder ls stays a personal folder (no search / app / project card)', () => {
    const result = classifyBashCommand('timeout 10 ls ~/Downloads', baseContext());
    expect(result.action).toBe('confirm');
    expect(result.target?.kind).toBe('personal_folder');
  });
});

// ============================================================
// review r2 中-4 — heredoc opening forms: the marker line's REAL head word
// (via the shared resolver) and a pipeline ending in a bare shell both feed
// the body to a shell; bodies run the full command-profile analysis with a
// one-level heredoc depth cap
// ============================================================

describe('review r2 中-4: heredoc opening forms beyond a bare first-word shell', () => {
  it.each([
    ['sudo bash <<EOF', "sudo bash <<EOF\nfind ~ -name x\nEOF"],
    ['cd /tmp && bash <<\'EOF\'', "cd /tmp && bash <<'EOF'\nfind ~ -name x\nEOF"],
    ['cat <<\'EOF\' | bash', "cat <<'EOF' | bash\nfind ~ -name x\nEOF"],
    ['cat <<\'EOF\' | sh', "cat <<'EOF' | sh\nfind ~ -name x\nEOF"],
  ])('%s scans the body — find over home asks', (_name, command) => {
    expectComputerSearch(classifyBashCommand(command, baseContext()));
  });

  it.each([
    ['rclone copy ~ remote:bk', "bash <<'EOF'\nrclone copy ~ remote:bk\nEOF"],
    ['ag -l secret ~', "bash <<'EOF'\nag -l secret ~\nEOF"],
    ['ack -l secret ~', "bash <<'EOF'\nack -l secret ~\nEOF"],
    ['hdiutil create -srcfolder ~ /tmp/x.dmg', "bash <<'EOF'\nhdiutil create -srcfolder ~ /tmp/x.dmg\nEOF"],
    ['restic backup ~', "bash <<'EOF'\nrestic backup ~\nEOF"],
    ['7z a /tmp/b.7z ~', "bash <<'EOF'\n7z a /tmp/b.7z ~\nEOF"],
    ['borg create ::x ~', "bash <<'EOF'\nborg create ::x ~\nEOF"],
  ])('H2③ tool inside the body asks as a whole-machine search: %s', (_name, command) => {
    expectComputerSearch(classifyBashCommand(command, baseContext()));
  });

  it('heredoc body tar over the project-files root is a whole-machine search (same as the direct form)', () => {
    expectComputerSearch(classifyBashCommand("bash <<'EOF'\ntar -czf /tmp/x.tgz ~/Polo/项目文件\nEOF", baseContext()));
  });

  it('benign body stays allowed: npm test', () => {
    expect(classifyBashCommand("bash <<'EOF'\nnpm test\nEOF", baseContext()).action).toBe('allow');
  });

  it('a pipeline NOT ending in a shell does not scan the body (cat | grep)', () => {
    expect(classifyBashCommand("cat <<'EOF' | grep x\nfind ~ -name x\nEOF", baseContext()).action).toBe('allow');
  });
});

// ============================================================
// H2③ — recursive-tool profiles (rclone / 7z / hdiutil / restic / borg / ag / ack / fd / tree)
// ============================================================

describe('H2③: common recursive tools ask when they sweep the home territory', () => {
  it.each([
    ['rclone copy ~ remote:bk', 'rclone copy ~ remote:bk'],
    ['rclone sync home', 'rclone sync ~ remote:bk'],
    ['rclone lsd over home', 'rclone lsd ~'],
    ['7z a into a home-rooted archive sweep', '7z a ~/b.7z ~'],
    ['hdiutil create -srcfolder ~', 'hdiutil create -srcfolder ~ out.dmg'],
    ['restic backup ~', 'restic backup ~'],
    ['borg create over home', 'borg create repo::archive ~'],
    ['ag -l secret ~', 'ag -l secret ~'],
    ['ack secret ~', 'ack secret ~'],
    ['fd pattern ~', 'fd pattern ~'],
    ['tree ~', 'tree ~'],
  ])('%s asks as a whole-machine search', (_name, command) => {
    expectComputerSearch(classifyBashCommand(command, baseContext()));
  });

  it.each([
    ['ls -la ~', 'ls -la ~'],
    ['cd ~', 'cd ~'],
    ['echo ~', 'echo ~'],
    ['grep -r todo src/', 'grep -r todo src/'],
    ['find . -name', "find . -name '*.ts'"],
    ['tar -czf dist.tgz ./dist', 'tar -czf dist.tgz ./dist'],
    ['cp -r ./a ./b', 'cp -r ./a ./b'],
    ['rsync -a ./src/ host:/x', 'rsync -a ./src/ host:/x'],
    ['ag TODO packages/', 'ag TODO packages/'],
    ['tree -L 2 ./', 'tree -L 2 ./'],
    ['npm test', 'npm test'],
    ['git status', 'git status'],
    ['7z a out.7z ./build', '7z a out.7z ./build'],
    ['rclone copy ./backup remote:bk', 'rclone copy ./backup remote:bk'],
    ['fd -e ts .', 'fd -e ts .'],
  ])('benign command stays allowed: %s', (_name, command) => {
    expect(classifyBashCommand(command, baseContext()).action).toBe('allow');
  });
});

// ============================================================
// Q1 ruling — the designation ancestor chain stops at the location root
// (classifier level; the PTU unattended exclusion is pinned in the
// pre-tool-use-checks isolated suite)
// ============================================================

describe('Q1: literal designation truncates at the designation floor', () => {
  it('naming ~/Documents exempts the WeCom folder under it (floor = the personal folder)', () => {
    // POO-425 (Q1, revised): entries INSIDE a personal folder take that
    // folder as the floor — naming ~/Documents frees exactly what sits
    // under it, glued prose included (loose ancestor).
    for (const message of ['~/Documents里面的企业微信文件', '看一下 ~/Documents 里的文件']) {
      const ctx = baseContext({ recentUserMessages: [message] });
      expect(classifyBashCommand(`cat "${HOME}/Documents/WXWork/x"`, ctx).action).toBe('allow');
    }
  });

  it('naming ~/Library/Containers does NOT exempt one container (floor = the app root)', () => {
    const ctx = baseContext({ recentUserMessages: ['看看 ~/Library/Containers 里哪个最占空间'] });
    const result = classifyBashCommand(`cat "${HOME}/Library/Containers/com.apple.mail/Data/x"`, ctx);
    expect(result.action).toBe('confirm');
    expect(result.target?.label).toBe('邮件');
  });

  it('naming ~/Library does NOT exempt Mail (system-managed tree keeps the app-root floor)', () => {
    const ctx = baseContext({ recentUserMessages: ['看看 ~/Library 里什么最占空间'] });
    const result = classifyBashCommand(`cat "${HOME}/Library/Mail/V9/x"`, ctx);
    expect(result.action).toBe('confirm');
    expect(result.target?.label).toBe('邮件');
  });

  it('naming ~/Documents does NOT exempt ~/Library/Mail — the exemption stays inside that personal folder', () => {
    const ctx = baseContext({ recentUserMessages: ['看看 ~/Documents 里有什么'] });
    const result = classifyBashCommand(`cat "${HOME}/Library/Mail/V9/x"`, ctx);
    expect(result.action).toBe('confirm');
    expect(result.target?.label).toBe('邮件');
  });

  it('naming the project-files root does NOT exempt one project (floor = the project directory)', () => {
    const ctx = baseContext({ recentUserMessages: [`看下 ${HOME}/Polo/项目文件 里的项目`] });
    const result = classifyBashCommand(`cat "${HOME}/Polo/项目文件/其他空间/预算项目/notes.md"`, ctx);
    expect(result.action).toBe('confirm');
    expect(result.target?.kind).toBe('other_project');
  });

  it('naming a space directory does NOT exempt one project either', () => {
    const ctx = baseContext({ recentUserMessages: [`看下 ${HOME}/Polo/项目文件/其他空间 里的项目`] });
    const result = classifyBashCommand(`cat "${HOME}/Polo/项目文件/其他空间/预算项目/notes.md"`, ctx);
    expect(result.action).toBe('confirm');
    expect(result.target?.kind).toBe('other_project');
  });

  it('naming the app root itself still exempts everything under it', () => {
    const ctx = baseContext({ recentUserMessages: [`看下 ${HOME}/Library/Containers/com.apple.mail 里的东西`] });
    expect(classifyBashCommand(`cat "${HOME}/Library/Containers/com.apple.mail/Data/y"`, ctx).action).toBe('allow');
  });

  it('naming a project directory still exempts its files', () => {
    const projectDir = `${HOME}/Polo/项目文件/其他空间/预算项目`;
    const ctx = baseContext({ recentUserMessages: [`看下 ${projectDir} 的报告`] });
    expect(classifyBashCommand(`cat "${projectDir}/notes.md"`, ctx).action).toBe('allow');
  });
});

// ============================================================
// L1 — isDesignated honors the opts the context was prepared with
// (the floor rides the same opts object; loose ancestors keep working)
// ============================================================

describe('L1: prepareContext/isDesignated share one opts object', () => {
  it('floor inside opts truncates the ancestor chain', () => {
    const opts = { floor: `${HOME}/Library/Containers/com.apple.mail` };
    const prepared = prepareContext(
      { platform: 'darwin', home: HOME, texts: [`看看 ${HOME}/Library/Containers 里哪个最占空间`], structuralRoots: [] },
      opts,
    );
    // The catalog parent is strictly ABOVE the floor → no longer a matchable ancestor.
    expect(isDesignated(`${HOME}/Library/Containers/com.apple.mail/Data/x`, prepared, opts).designated).toBe(false);
    // The floor itself is still a matchable ancestor.
    const withRoot = prepareContext(
      { platform: 'darwin', home: HOME, texts: [`看下 ${HOME}/Library/Containers/com.apple.mail 里的东西`], structuralRoots: [] },
      opts,
    );
    expect(isDesignated(`${HOME}/Library/Containers/com.apple.mail/Data/x`, withRoot, opts).designated).toBe(true);
  });

  it('loose ancestors survive the shared-opts path (glued prose after a personal folder)', () => {
    const opts = { looseAncestors: [`${HOME}/Documents`] };
    const prepared = prepareContext(
      { platform: 'darwin', home: HOME, texts: ['检查一下~/Documents有没有多余文件'], structuralRoots: [] },
      opts,
    );
    expect(isDesignated(`${HOME}/Documents/笔记.md`, prepared, opts).designated).toBe(true);
  });

  it('a floor above the target is ignored (behavior matches no floor)', () => {
    const opts = { floor: `${HOME}/Polo/项目文件/其他空间` };
    const texts = ['读一下 ~/Library/Containers/com.apple.mail/Data/y'];
    const prepared = prepareContext({ platform: 'darwin', home: HOME, texts, structuralRoots: [] }, opts);
    const plain = prepareContext({ platform: 'darwin', home: HOME, texts, structuralRoots: [] });
    const target = `${HOME}/Library/Containers/com.apple.mail/Data/y`;
    expect(isDesignated(target, prepared, opts).designated).toBe(isDesignated(target, plain).designated);
  });
});

// ============================================================
// L8 — same-kind aggregation carries every target
// ============================================================

describe('L8: one card can involve several same-kind targets', () => {
  it('cp between Mail and Messages reports BOTH apps in sameKindTargets', () => {
    const result = classifyBashCommand(`cp -r "${HOME}/Library/Mail/V9" "${HOME}/Library/Messages/backup"`, baseContext());
    expect(result.action).toBe('confirm');
    expect(result.target?.label).toBe('邮件');
    expect(result.sameKindTargets?.map((t) => t.label)).toEqual(['邮件', '信息']);
    expect(result.sameKindTargets?.map((t) => t.appId)).toEqual(['mail', 'messages']);
  });
});

// ============================================================
// H1 — parent-directory targets carry parentDir + generic names
// ============================================================

describe('H1: parent-directory targets are marked and generically named', () => {
  it('the catalog parent card is marked parentDir with its category id', () => {
    const result = classifyBashCommand(`ls "${HOME}/Library/Containers"`, baseContext());
    expect(result.action).toBe('confirm');
    expect(result.target?.parentDir).toBe(true);
    expect(result.target?.label).toBe('应用容器资料');
    expect(result.target?.appId).toBe('containers');
  });

  it('the project-files root card is a generically named other_project', () => {
    const result = classifyBashCommand(`ls "${HOME}/Polo/项目文件"`, baseContext());
    expect(result.action).toBe('confirm');
    expect(result.target?.parentDir).toBe(true);
    expect(result.target?.label).toBe('项目文件');
    expect(result.target?.root).toBe(normalizeAccessPath('~/Polo/项目文件'));
  });

  it('a space directory grants at the SPACE dir (session key), not the files root', () => {
    const result = classifyBashCommand(`rm -rf "${HOME}/Polo/项目文件/空间甲"`, baseContext());
    expect(result.action).toBe('confirm');
    expect(result.target?.parentDir).toBe(true);
    expect(result.target?.label).toBe('空间 空间甲 的项目文件');
    expect(result.target?.root).toBe(normalizeAccessPath('~/Polo/项目文件/空间甲'));
  });

  it('a real project hit is not marked parentDir', () => {
    const result = classifyBashCommand(`cat "${HOME}/Polo/项目文件/其他空间/预算项目/notes.md"`, baseContext());
    expect(result.action).toBe('confirm');
    expect(result.target?.parentDir).toBeUndefined();
    expect(result.target?.label).toBe('项目「预算项目」');
  });
});
