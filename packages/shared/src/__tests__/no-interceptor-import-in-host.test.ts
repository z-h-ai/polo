import { describe, expect, it } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// POO-348 U2a source constraint: unified-network-interceptor.ts installs a
// global fetch proxy at module top level, so host-side code (PiAgent host,
// pi-agent-server subprocess service) must never import it. The only legal
// import sources for registry/adapter-hint helpers are the side-effect-free
// pi-context-registry.ts and (for interceptor-facing code) interceptor-common.ts.

const REPO_ROOT = join(import.meta.dir, '..', '..', '..', '..');

const SCAN_ROOTS = [
  join(REPO_ROOT, 'packages', 'shared', 'src', 'agent'),
  join(REPO_ROOT, 'packages', 'pi-agent-server', 'src'),
];

/**
 * Module-graph edges into the interceptor: static imports, dynamic import(),
 * require() and re-exports. Anything else (comments, plain string path
 * arguments such as --require/--preload values, mentions in docs) is not an
 * import and must not be flagged.
 */
const FORBIDDEN_PATTERNS = [
  /import\s[^;\n]*?from\s*['"][^'"]*unified-network-interceptor/,
  /import\s*\(\s*['"][^'"]*unified-network-interceptor/,
  /require\s*\(\s*['"][^'"]*unified-network-interceptor/,
  /export\s[^;\n]*?from\s*['"][^'"]*unified-network-interceptor/,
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

describe('host code never imports the fetch-patching interceptor', () => {
  it('scan roots exist and contain source files', () => {
    for (const root of SCAN_ROOTS) {
      expect(existsSync(root)).toBe(true);
    }
    const files = SCAN_ROOTS.flatMap(listSourceFiles);
    expect(files.length).toBeGreaterThan(0);
  });

  it('guard patterns catch real import statements but not comments or --require path strings', () => {
    const realImport = stripComments(
      `import { x } from '../unified-network-interceptor.ts';\n`
      + `const m = await import('../unified-network-interceptor.ts');\n`
      + `export { x } from './unified-network-interceptor.ts';\n`,
    );
    expect(FORBIDDEN_PATTERNS.some(p => p.test(realImport))).toBe(true);

    const allowedForms = stripComments(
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
      const stripped = stripComments(readFileSync(file, 'utf-8'));
      for (const pattern of FORBIDDEN_PATTERNS) {
        if (pattern.test(stripped)) {
          violations.push(`${file} matches ${pattern.source}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('the legal side-effect-free entry points exist for host imports', () => {
    expect(existsSync(join(REPO_ROOT, 'packages', 'shared', 'src', 'pi-context-registry.ts'))).toBe(true);
    expect(existsSync(join(REPO_ROOT, 'packages', 'shared', 'src', 'interceptor-common.ts'))).toBe(true);
  });
});
