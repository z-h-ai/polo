/**
 * POO-425 (B1): the ONE 「real head word」 resolver for bash commands.
 *
 * The review found two parsers drifting apart: the dangerous-word gate read
 * `PermissionManager.getBaseCommand` (strips only `sudo`), while the grant
 * key used `commandGrantKey`'s own wrapper strip (which did not skip sudo's
 * option values). A wrapper that either side failed to strip — `time`,
 * `nohup`, `env FOO=1`, `timeout 10`, `sudo -u root` … — let a dangerous
 * command carry a remember button under the wrapper's name.
 *
 * This module is the shared fix: quote-aware tokenization reuses
 * `shell-lexer.ts` (no second tokenizer), then leading wrapper words and
 * assignment prefixes are stripped layer by layer (max 8) before the real
 * head word is read. Purely lexical, never throws — anything it cannot
 * resolve (missing option value, unknown wrapper option, unclosed quote,
 * unbalanced substitution, layer overflow) is reported as `ambiguous` and
 * every consumer treats that as 「do not remember / fall back」.
 */

import { parseLine, type Word } from './shell-lexer.ts';

/**
 * Same convention as `catastrophic-command.ts`: on Windows the backslash is
 * a path separator, not an escape (cmd.exe / PowerShell lexing).
 */
const BACKSLASH_ESCAPE = process.platform !== 'win32';

// ============================================================
// PUBLIC TYPES
// ============================================================

export interface CommandHead {
  /**
   * The real head word after stripping wrapper words and assignment
   * prefixes. Original case, path NOT stripped (the grant key does that).
   * `undefined` when nothing remains (bare wrapper like `sudo -i`, an
   * assignment-only prefix, a leading option, or a redirect-only command).
   */
  word: string | undefined;
  /**
   * The head word and the words after it (dequoted; redirect targets and
   * heredoc bodies are not part of the word stream). The grant key reads the
   * first two; the destructive-flag table reads all. Empty when `word` is
   * `undefined`.
   */
  words: string[];
  /**
   * Any step could not be resolved with certainty: a missing option value,
   * a wrapper option outside its known table, nesting beyond the layer cap,
   * an unclosed quote, an unbalanced `$(…)` / backtick, or an unresolvable
   * expansion in the head word.
   */
  ambiguous: boolean;
}

// ============================================================
// SEGMENT SPLITTING (reuses the shell-lexer's simple-command split)
// ============================================================

/**
 * Split a command into segments at `&&`, `||`, `;`, `|` and newlines — never
 * inside quotes, `$(…)` or backticks. The shell-lexer already splits exactly
 * like this (plus background `&` and parens, which only ADDS segment
 * boundaries — the safe direction); its per-command texts are the segments.
 */
export function splitCommandSegments(command: string): string[] {
  try {
    return parseLine(command, BACKSLASH_ESCAPE, true)
      .map((cmd) => cmd.text)
      .filter((text) => text.length > 0);
  } catch {
    return command.trim() === '' ? [] : [command];
  }
}

/** One head per segment. */
export function commandHeads(command: string): CommandHead[] {
  return splitCommandSegments(command).map((segment) => commandHead(segment));
}

// ============================================================
// WRAPPER WORD TABLE (POO-425 review B1: 剥包装词及取值选项)
// ============================================================

/** POSIX assignment prefix (`FOO=bar`, `ENV[0]=x`) — never a command word. */
const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*(\[[^=]*\])?=/;

/** Max wrapper words stripped before the head is declared ambiguous. */
const MAX_WRAPPER_LAYERS = 8;

interface WrapperSpec {
  /** Short options that consume a SEPARATE value word (exact `-u`). */
  valueShort?: ReadonlySet<string>;
  /** Short flags WITHOUT a value (exact letter or a cluster of these). */
  flags?: ReadonlySet<string>;
  /**
   * Every `-…` token is an option (sudo / doas / pkexec / arch). Without
   * this, an option outside `flags`/`valueShort` is ambiguous.
   */
  skipAllOptions?: boolean;
  /** `--name=value` long forms that take a value (any `--x=y` is skipped; set = informational + watch's exception). */
  ambiguousLong?: ReadonlySet<string>;
  /** Non-option words to skip AFTER the options (timeout duration, flock lock file). */
  consumeWords?: number;
  /** `NAME=VALUE` assignment words are skipped (env). */
  skipAssignments?: boolean;
  /** The wrapper accepts NO options at all (nohup) — even `--` is a command. */
  noOptions?: boolean;
}

const WRAPPERS: Readonly<Record<string, WrapperSpec>> = {
  sudo: { skipAllOptions: true, valueShort: new Set(['u', 'g', 'p', 'C', 'D', 'r', 't', 'T', 'U', 'h']) },
  doas: { skipAllOptions: true, valueShort: new Set(['u', 'C']) },
  pkexec: { skipAllOptions: true, valueShort: new Set<string>() },
  arch: { skipAllOptions: true },

  command: { flags: new Set(['p', 'v', 'V']) },
  builtin: { flags: new Set(['p', 'v', 'V']) },
  exec: { flags: new Set(['p', 'v', 'V']) },

  nohup: { noOptions: true },
  time: { flags: new Set(['a', 'p', 'l']), valueShort: new Set(['o']) },
  env: {
    flags: new Set(['i', '0', 'v']),
    valueShort: new Set(['u', 'C']),
    skipAssignments: true,
  },
  nice: { valueShort: new Set(['n']) },
  timeout: { flags: new Set(['v']), valueShort: new Set(['s', 'k']), consumeWords: 1 },
  gtimeout: { flags: new Set(['v']), valueShort: new Set(['s', 'k']), consumeWords: 1 },
  caffeinate: { flags: new Set(['d', 'i', 'm', 's', 'u']), valueShort: new Set(['w', 't']) },
  ionice: { valueShort: new Set(['c', 'n', 'p']) },
  setsid: { flags: new Set(['w', 'f', 'c']) },
  stdbuf: { valueShort: new Set(['o', 'e', 'i']) },
  watch: { flags: new Set(['d', 'e', 't', 'b', 'c', 'x', 'g', 'q']), valueShort: new Set(['n']), ambiguousLong: new Set(['command']) },
  flock: { flags: new Set(['s', 'x', 'n', 'o']), valueShort: new Set(['w', 'E', 'u']), consumeWords: 1 },
};

// ============================================================
// RESOLVER
// ============================================================

/** Dequoted text of one lexer word. */
function wordText(word: Word): string {
  return word.segs.map((seg) => seg.text).join('');
}

/**
 * True when the text ends inside a quote or an unclosed `$(…)` / backtick —
 * the lexer would silently swallow the rest of the segment, so the head can
 * never be trusted. Rough paren counting is deliberately conservative: an
 * unbalanced construct here only ever ADDS ambiguity (the ask-again
 * direction), never removes it.
 */
function hasUnclosedConstruct(src: string): boolean {
  let i = 0;
  const n = src.length;
  let inSingle = false;
  let inDouble = false;
  let subDepth = 0;
  let backtickOpen = false;
  while (i < n) {
    const c = src.charAt(i);
    if (inSingle) {
      if (c === "'") inSingle = false;
      i++;
      continue;
    }
    if (inDouble) {
      if (c === '\\' && i + 1 < n) {
        i += 2;
        continue;
      }
      if (c === '"') {
        inDouble = false;
        i++;
        continue;
      }
      if (c === '$' && src.charAt(i + 1) === '(') {
        subDepth++;
        i += 2;
        continue;
      }
      if (c === '`') {
        backtickOpen = !backtickOpen;
        i++;
        continue;
      }
      i++;
      continue;
    }
    if (c === '\\' && i + 1 < n) {
      i += 2;
      continue;
    }
    if (c === "'") {
      inSingle = true;
      i++;
      continue;
    }
    if (c === '"') {
      inDouble = true;
      i++;
      continue;
    }
    if (c === '$' && src.charAt(i + 1) === '(') {
      subDepth++;
      i += 2;
      continue;
    }
    if (c === '`') {
      backtickOpen = !backtickOpen;
      i++;
      continue;
    }
    i++;
  }
  return inSingle || inDouble || subDepth > 0 || backtickOpen;
}

/**
 * The head word of ONE command segment. Quote-aware tokenization is
 * delegated to `shell-lexer.ts`; this function only strips leading wrapper
 * words / assignment prefixes and reads what remains.
 */
export function commandHead(segment: string): CommandHead {
  try {
    if (hasUnclosedConstruct(segment)) {
      return { word: undefined, words: [], ambiguous: true };
    }
    const commands = parseLine(segment, BACKSLASH_ESCAPE, true);
    return headFromWords(commands[0]?.words ?? []);
  } catch {
    return { word: undefined, words: [], ambiguous: true };
  }
}

/** Wrapper-strip loop over the lexer words of one segment. */
function headFromWords(words: Word[]): CommandHead {
  const texts = words.map(wordText);
  const n = texts.length;
  let i = 0;
  let layers = 0;
  while (i < n) {
    const token = texts[i]!;
    if (ASSIGNMENT_RE.test(token)) {
      i++;
      continue;
    }
    const spec = WRAPPERS[token];
    if (!spec) break;
    layers++;
    if (layers > MAX_WRAPPER_LAYERS) {
      return { word: undefined, words: [], ambiguous: true };
    }
    i++;
    const after = consumeWrapper(spec, texts, i);
    if (after.ambiguous) {
      return { word: undefined, words: [], ambiguous: true };
    }
    i = after.index;
  }

  const head = texts[i];
  if (head === undefined) {
    // 剥完什么都不剩：裸包装词（sudo -i / env / caffeinate）、只剩赋值、
    // 只剩重定向（exec > file）。
    return { word: undefined, words: [], ambiguous: false };
  }
  if (head.startsWith('-')) {
    // 真实首词是选项：不认识，按 headless 处理（多问方向）。
    return { word: undefined, words: [], ambiguous: false };
  }
  const rest = texts.slice(i);
  const headWord = words[i];
  const headIsSubstitution = headWord?.segs.some((seg) => seg.q === 'cmdsub' || seg.q === 'backtick') ?? false;
  if (head.includes('$') || head.includes('`') || headIsSubstitution) {
    // The head word itself is an unresolvable expansion.
    return { word: head, words: rest, ambiguous: true };
  }
  return { word: head, words: rest, ambiguous: false };
}

/**
 * Consume one wrapper word's options and value words. Returns the index of
 * the next candidate token (the next wrapper word, assignment, or the real
 * head) and whether an option could not be resolved.
 */
function consumeWrapper(
  spec: WrapperSpec,
  texts: string[],
  start: number,
): { index: number; ambiguous: boolean } {
  const n = texts.length;
  let i = start;

  while (i < n) {
    const token = texts[i]!;
    if (spec.skipAssignments && ASSIGNMENT_RE.test(token)) {
      i++;
      continue;
    }
    if (spec.noOptions || !token.startsWith('-')) break;
    if (token === '--') {
      // End-of-options marker: the next token is the command.
      i++;
      break;
    }
    if (token.startsWith('--')) {
      const name = token.slice(2).split('=')[0] ?? '';
      if (spec.ambiguousLong?.has(name)) return { index: i, ambiguous: true };
      if (token.includes('=')) {
        // `--name=value` is lexically self-contained — skip it whole.
        i++;
        continue;
      }
      // A long option without `=` may or may not consume the next word.
      return { index: i, ambiguous: true };
    }
    // Short option(s): `-x`, `-xVALUE`, `-xy` clusters.
    const letters = token.slice(1);
    if (spec.skipAllOptions) {
      const first = letters.charAt(0);
      if (spec.valueShort?.has(letters)) {
        // Exact value-taking short option: consume the value word.
        if (i + 1 >= n) return { index: i, ambiguous: true };
        i += 2;
        continue;
      }
      if (first && spec.valueShort?.has(first) && letters.length > 1) {
        // Glued value (`-uroot`): the rest of the token IS the value.
        i++;
        continue;
      }
      i++;
      continue;
    }
    const allFlags = [...letters].every((ch) => spec.flags?.has(ch) ?? false);
    if (allFlags && letters.length > 0) {
      i++;
      continue;
    }
    const first = letters.charAt(0);
    if (first && spec.valueShort?.has(first)) {
      if (letters.length === 1) {
        if (i + 1 >= n) return { index: i, ambiguous: true };
        i += 2;
        continue;
      }
      // Glued value (`-n10`, `-c3`, `-o0`).
      i++;
      continue;
    }
    return { index: i, ambiguous: true };
  }

  // Value words that belong to the wrapper itself (timeout duration, flock
  // lock file) — the command starts after them.
  for (let k = 0; k < (spec.consumeWords ?? 0); k++) {
    if (i < n && !texts[i]!.startsWith('-')) i++;
  }
  return { index: i, ambiguous: false };
}
