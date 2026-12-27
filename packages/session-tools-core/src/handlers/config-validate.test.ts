import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { handleConfigValidate } from './config-validate.ts';

function createCtx(workspacePath: string) {
  return {
    sessionId: 'test-session',
    workspacePath,
    get sourcesPath() { return join(workspacePath, 'sources'); },
    get skillsPath() { return join(workspacePath, 'skills'); },
    plansFolderPath: join(workspacePath, 'plans'),
    callbacks: {
      onPlanSubmitted: () => {},
      onAuthRequest: () => {},
    },
    fs: {
      exists: (path: string) => existsSync(path),
      readFile: (path: string) => readFileSync(path, 'utf-8'),
      readFileBuffer: (path: string) => readFileSync(path),
      writeFile: (path: string, content: string) => writeFileSync(path, content),
      isDirectory: (path: string) => existsSync(path) && statSync(path).isDirectory(),
      readdir: (path: string) => readdirSync(path),
      stat: (path: string) => {
        const s = statSync(path);
        return { size: s.size, isDirectory: () => s.isDirectory() };
      },
    },
    validators: undefined,
    loadSourceConfig: () => null,
  } as const;
}

describe('config-validate automations target', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'config-validate-automations-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('validates automations.json when present', async () => {
    writeFileSync(join(tempDir, 'automations.json'), JSON.stringify({ version: 2, automations: {} }));

    const result = await handleConfigValidate(createCtx(tempDir), { target: 'automations' });
    expect(result.content[0]?.text).toContain('Validation passed');
  });

  it('returns no-config message when automations.json does not exist', async () => {
    const result = await handleConfigValidate(createCtx(tempDir), { target: 'automations' });
    expect(result.content[0]?.text).toContain('No automations.json');
  });
});

// POO-551：文件内自算的配置目录（POLO_AI_CONFIG_DIR || homedir()/.polo-ai）。
// handleConfigValidate 每次调用时读环境变量，进程内改 env 即可；同时把
// HOME/USERPROFILE 也指到临时目录——将来若回归成只用 homedir()，这里读到的是
// 临时目录里不存在的 <tmp>/.polo-ai/config.json（File not found），绝不碰真实档案。
describe('config-validate follows POLO_AI_CONFIG_DIR (POO-551)', () => {
  let tempDir: string;
  let saved: { configDir?: string; home?: string; userProfile?: string };

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'config-validate-config-dir-'));
    saved = {
      configDir: process.env.POLO_AI_CONFIG_DIR,
      home: process.env.HOME,
      userProfile: process.env.USERPROFILE,
    };
    process.env.POLO_AI_CONFIG_DIR = tempDir;
    process.env.HOME = tempDir;
    process.env.USERPROFILE = tempDir;
    // 故意放一份不合法的 config.json：校验读了哪一份，错误信息里见分晓。
    writeFileSync(join(tempDir, 'config.json'), '{ not valid json', { mode: 0o600 });
  });

  afterEach(() => {
    if (saved.configDir === undefined) delete process.env.POLO_AI_CONFIG_DIR;
    else process.env.POLO_AI_CONFIG_DIR = saved.configDir;
    if (saved.home === undefined) delete process.env.HOME;
    else process.env.HOME = saved.home;
    if (saved.userProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = saved.userProfile;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('fallback 校验读的是配置目录里的那份（错误信息带临时目录里的 config.json 路径）', async () => {
    const result = await handleConfigValidate(createCtx(tempDir), { target: 'config' });
    const text = result.content[0]?.text ?? '';
    expect(text).toContain('Validation failed');
    expect(text).toContain(join(tempDir, 'config.json'));
    expect(text).toContain('Invalid JSON');
  });

  it('配置目录里没有 config.json 时按「文件不存在」处理，不读真实档案', async () => {
    rmSync(join(tempDir, 'config.json'));
    const result = await handleConfigValidate(createCtx(tempDir), { target: 'config' });
    const text = result.content[0]?.text ?? '';
    expect(text).toContain('Validation failed');
    expect(text).toContain(join(tempDir, 'config.json'));
    expect(text).toContain('File not found');
  });
});
