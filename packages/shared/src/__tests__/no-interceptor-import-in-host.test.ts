import { describe, expect, it } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// POO-348 U2a source constraint: unified-network-interceptor.ts installs a
// global fetch proxy at module top level, so host-side code (PiAgent host,
// pi-agent-server subprocess service) must never import it. Host and subprocess
// code should import registry/adapter-hint helpers from the side-effect-free
// pi-context-registry.ts (interceptor-common.ts re-exports them for
// interceptor-facing consumers, but initializes log directories at load time).

const REPO_ROOT = join(import.meta.dir, '..', '..', '..', '..');

const SCAN_ROOTS = [
  join(REPO_ROOT, 'packages', 'shared', 'src', 'agent'),
  join(REPO_ROOT, 'packages', 'pi-agent-server', 'src'),
];

/**
 * Module-graph edges into the interceptor: static imports (including bare
 * side-effect imports and multiline named imports), dynamic import(),
 * require(), and re-exports. Anything else (comments, plain string path
 * arguments such as --require/--preload values, mentions in docs) is not an
 * import and must not be flagged.
 */
const FORBIDDEN_PATTERNS = [
  /\bimport\s+['"][^'"]*unified-network-interceptor/,
  /\bimport\s+[^;]*?\bfrom\s*['"][^'"]*unified-network-interceptor/,
  /\bimport\s*\(\s*['"][^'"]*unified-network-interceptor/,
  /\brequire\s*\(\s*['"][^'"]*unified-network-interceptor/,
  /\bexport\s+[^;]*?\bfrom\s*['"][^'"]*unified-network-interceptor/,
];

function isSourceFile(name: string): boolean {
  return name.endsWith('.ts')
    && !name.endsWith('.test.ts')
    && !name.endsWith('.isolated.ts');
}

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      // Test directories are not production import surface.
      if (entry.name === '__tests__' || entry.name === 'node_modules' || entry.name === 'dist') continue;
      out.push(...listSourceFiles(full));
    } else if (entry.isFile() && isSourceFile(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Remove comments so mentions of the module inside comments don't count as
 * imports. Block comments via regex; line comments via a small scanner that
 * tracks string literal state so `https://` inside strings is left intact.
 */
function stripBlockComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ');
}

function stripLineComments(text: string): string {
  let result = '';
  let i = 0;
  let state: 'none' | 'single' | 'double' | 'template' = 'none';
  while (i < text.length) {
    const ch = text[i]!;
    if (state === 'none' && ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '\\' && state !== 'none') {
      result += ch + (text[i + 1] ?? '');
      i += 2;
      continue;
    }
    if (state === 'none' && ch === "'") state = 'single';
    else if (state === 'none' && ch === '"') state = 'double';
    else if (state === 'none' && ch === '`') state = 'template';
    else if (state === 'single' && ch === "'") state = 'none';
    else if (state === 'double' && ch === '"') state = 'none';
    else if (state === 'template' && ch === '`') state = 'none';
    result += ch;
    i++;
  }
  return result;
}

function stripComments(source: string): string {
  return stripLineComments(stripBlockComments(source));
}

function normalizeForScan(source: string): string {
  return stripComments(source).replace(/\s+/g, ' ');
}

describe('host code never imports the fetch-patching interceptor', () => {
  it('scan roots exist and contain source files', () => {
    for (const root of SCAN_ROOTS) {
      expect(existsSync(root)).toBe(true);
    }
    const files = SCAN_ROOTS.flatMap(listSourceFiles);
    expect(files.length).toBeGreaterThan(0);
  });

  it('guard patterns catch real import statements (incl. bare and multiline) but not comments or --require path strings', () => {
    const forbiddenSamples = [
      `import '../unified-network-interceptor.ts';`,
      `import { x } from '../unified-network-interceptor.ts';`,
      `import {\n  x,\n  y,\n} from '../unified-network-interceptor.ts';`,
      `const m = await import('../unified-network-interceptor.ts');`,
      `const m = require('../unified-network-interceptor.ts');`,
      `export {\n  x,\n} from './unified-network-interceptor.ts';`,
    ];
    for (const sample of forbiddenSamples) {
      const normalized = normalizeForScan(sample);
      expect(FORBIDDEN_PATTERNS.some(p => p.test(normalized))).toBe(true);
    }

    const allowedForms = normalizeForScan(
      `// see unified-network-interceptor.ts docs for the SSE contract\n`
      + `/* import x from 'unified-network-interceptor.ts' — removed */\n`
      + `const args = ['--require', join('packages', 'shared', 'src', 'unified-network-interceptor.ts')];\n`
      + `const url = 'https://example.com/unified-network-interceptor';\n`,
    );
    expect(FORBIDDEN_PATTERNS.some(p => p.test(allowedForms))).toBe(false);
  });

  it('no production source file under host roots imports unified-network-interceptor', () => {
    const violations: string[] = [];
    for (const file of SCAN_ROOTS.flatMap(listSourceFiles)) {
      const normalized = normalizeForScan(readFileSync(file, 'utf-8'));
      for (const pattern of FORBIDDEN_PATTERNS) {
        if (pattern.test(normalized)) {
          violations.push(`${file} matches ${pattern.source}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('the side-effect-free host registry and interceptor-common re-export entry points exist', () => {
    expect(existsSync(join(REPO_ROOT, 'packages', 'shared', 'src', 'pi-context-registry.ts'))).toBe(true);
    expect(existsSync(join(REPO_ROOT, 'packages', 'shared', 'src', 'interceptor-common.ts'))).toBe(true);
  });
});
