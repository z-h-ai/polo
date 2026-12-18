// shell-lexer.ts — quote-aware lexical analysis and "simple command" splitting.
//
// The goal is not a complete shell grammar; it is to split a command string into
// simple commands accurately enough for the catastrophic-command detector, while
// keeping per-word "segmented quote info" so the upper layer can decide whether
// a tilde / variable expansion actually happens:
//   - separators: `;` `&&` `||` `|` `|&` `&` newline `(` `)`
//   - quotes: single (literal), double ($-expansion still applies inside),
//     backslash escapes (POSIX only)
//   - command substitution `$(...)` / backticks become their own segment
//     (the upper layer recursively detects commands inside them)
//   - redirect targets (`>` `>>` `2>&1` `&>`) are not kept as arguments;
//     herestring (`<<<`) targets are kept separately
//   - heredoc bodies (`<<EOF` `<<-EOF` `<<'EOF'`) never enter the word stream;
//     they are attached to the owning command's heredocOps
//
// The same lexer is used for Windows (cmd.exe / PowerShell) with
// backslashEscape=false (backslash is a path separator there).

/** How a segment was quoted in the source text. */
export type SegQuote = 'none' | 'single' | 'double' | 'cmdsub' | 'backtick';

export interface Seg {
  q: SegQuote;
  text: string;
}

export interface Word {
  segs: Seg[];
  raw: string;
}

export type OpKind = 'redir' | 'heredoc' | 'herestring';

export interface OpTok {
  kind: OpKind;
  text: string;
  delim?: string;
  strip?: boolean;
  body?: string; // heredoc body; filled in only after the whole line is lexed
}

export interface SimpleCommand {
  words: Word[];
  heredocOps: OpTok[];
  herestrings: Word[];
  /** Index of the owning pipeline: commands in one pipeline share it. */
  pipe: number;
  text: string;
  start: number;
  /** Backfilled by the rule layer: this command is a bare shell reading a script from stdin (bash / sh -s …) */
  readsStdin?: boolean;
  /** Backfilled by the rule layer: that bare shell was started under sudo (stdin commands run as root) */
  stdinPriv?: boolean;
}

const OP_CHARS = new Set([' ', '\t', '\r', '\n', ';', '|', '&', '(', ')', '<', '>']);
const DELIM_STOP = /[\s;&|<>()]/;

export function parseLine(src: string, backslashEscape: boolean, posix: boolean): SimpleCommand[] {
  const n = src.length;
  let i = 0;
  let cmdStart = 0;
  let pipe = 0;
  const cmds: SimpleCommand[] = [];
  let cur: SimpleCommand | null = null;
  // Read through functions so TypeScript does not narrow assignments made inside closures
  const curCmd = (): SimpleCommand | null => cur;
  const pendingHd: OpTok[] = [];
  let targetSlot: 'redir' | 'herestring' | null = null;

  // Segments of the current word
  let segs: Seg[] = [];
  let seg: Seg | null = null;
  const curSeg = (): Seg | null => seg;
  let inWord = false;
  let wordStart = 0;

  const ensureCmd = (): SimpleCommand => {
    if (!cur) {
      cur = { words: [], heredocOps: [], herestrings: [], pipe, text: '', start: cmdStart };
      cmds.push(cur);
    }
    return cur;
  };
  const flushSeg = () => {
    if (seg && seg.text) segs.push(seg);
    seg = null;
  };
  const add = (q: SegQuote, text: string) => {
    if (!seg || seg.q !== q) {
      flushSeg();
      seg = { q, text: '' };
    }
    seg.text += text;
  };
  const addSeg = (s: Seg) => {
    flushSeg();
    segs.push(s);
  };
  const startWord = () => {
    if (!inWord) {
      inWord = true;
      wordStart = i;
      ensureCmd();
    }
  };
  const endWord = () => {
    if (!inWord) return;
    flushSeg();
    const w: Word = { segs, raw: src.slice(wordStart, i) };
    segs = [];
    inWord = false;
    if (targetSlot) {
      if (targetSlot === 'herestring' && cur) cur.herestrings.push(w);
      targetSlot = null;
      return;
    }
    if (cur) cur.words.push(w);
  };
  /** Close the current simple command; newPipe=true means the following command starts another pipeline / list item */
  const closeCmd = (endIdx: number, newPipe: boolean) => {
    if (cur) cur.text = src.slice(cur.start, endIdx).trim();
    cur = null;
    targetSlot = null;
    cmdStart = i;
    if (newPipe) pipe++;
  };

  // Scan from the '(' index to its matching ')', returning the inner text
  const scanBalanced = (open: number): { inner: string; end: number } => {
    let depth = 0;
    let k = open;
    const startJ = open + 1;
    while (k < n) {
      const ch = src.charAt(k);
      if (ch === '\\' && backslashEscape) {
        k += 2;
        continue;
      }
      if (ch === "'") {
        const e = src.indexOf("'", k + 1);
        k = e < 0 ? n : e + 1;
        continue;
      }
      if (ch === '"') {
        k++;
        while (k < n && src.charAt(k) !== '"') {
          if (src.charAt(k) === '\\' && backslashEscape) k++;
          k++;
        }
        k++;
        continue;
      }
      if (ch === '`' && posix) {
        const e = src.indexOf('`', k + 1);
        k = e < 0 ? n : e + 1;
        continue;
      }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) return { inner: src.slice(startJ, k), end: k + 1 };
      }
      k++;
    }
    return { inner: src.slice(startJ, n), end: n };
  };
  const scanBacktick = (start: number): { inner: string; end: number } => {
    let k = start + 1;
    while (k < n) {
      if (src.charAt(k) === '\\' && backslashEscape) {
        k += 2;
        continue;
      }
      if (src.charAt(k) === '`') return { inner: src.slice(start + 1, k), end: k + 1 };
      k++;
    }
    return { inner: src.slice(start + 1, n), end: n };
  };

  // After a newline: consume the bodies of all pending heredocs in order
  const consumeHeredocBodies = () => {
    if (!pendingHd.length) return;
    for (const hd of pendingHd) {
      let body = '';
      while (i < n) {
        const e = src.indexOf('\n', i);
        const lineEnd = e < 0 ? n : e;
        const line = src.slice(i, lineEnd);
        const cmp = hd.strip ? line.replace(/^\t+/, '') : line;
        i = e < 0 ? n : e + 1;
        if (cmp === hd.delim) break;
        body += (body ? '\n' : '') + line;
      }
      hd.body = body;
    }
    pendingHd.length = 0;
    cmdStart = i;
  };

  const readRedir = () => {
    const start = i;
    ensureCmd();
    let kind: OpKind = 'redir';
    let delim: string | undefined;
    let strip = false;
    if (src.charAt(i) === '&') i++; // &> / &>>
    if (src.charAt(i) === '<') {
      if (src.charAt(i + 1) === '<') {
        if (src.charAt(i + 2) === '<') {
          i += 3;
          kind = 'herestring';
        } else {
          i += 2;
          kind = 'heredoc';
          if (src.charAt(i) === '-') {
            strip = true;
            i++;
          }
          while (i < n && (src.charAt(i) === ' ' || src.charAt(i) === '\t')) i++;
          let d = '';
          while (i < n && !DELIM_STOP.test(src.charAt(i))) {
            const ch = src.charAt(i);
            if (ch === "'" || ch === '"') {
              const e = src.indexOf(ch, i + 1);
              if (e < 0) {
                d += src.slice(i + 1);
                i = n;
              } else {
                d += src.slice(i + 1, e);
                i = e + 1;
              }
              continue;
            }
            if (ch === '\\' && backslashEscape && i + 1 < n) {
              d += src.charAt(i + 1);
              i += 2;
              continue;
            }
            d += ch;
            i++;
          }
          delim = d;
        }
      } else {
        i++;
        if (src.charAt(i) === '>') i++; // <>
      }
    } else {
      i++; // '>'
      if (src.charAt(i) === '>') i++; // '>>'
      if (src.charAt(i) === '&') i++; // '>&' / '>>&'
      else if (src.charAt(i) === '|') i++; // '>|'
    }
    const op: OpTok = { kind, text: src.slice(start, i), delim, strip };
    if (kind === 'heredoc') {
      pendingHd.push(op);
      if (cur) cur.heredocOps.push(op);
      targetSlot = null;
    } else {
      targetSlot = kind === 'herestring' ? 'herestring' : 'redir';
    }
  };

  while (i < n) {
    const c = src.charAt(i);

    if (!inWord) {
      if (c === ' ' || c === '\t' || c === '\r') {
        i++;
        continue;
      }
      if (c === '#' && !targetSlot) {
        while (i < n && src.charAt(i) !== '\n') i++;
        continue;
      }
      if (c === '\n') {
        const end = i;
        i++;
        consumeHeredocBodies();
        closeCmd(end, true);
        continue;
      }
      if (c === ';') {
        const end = i;
        i++;
        while (i < n && (src.charAt(i) === ';' || src.charAt(i) === '&')) i++;
        closeCmd(end, true);
        continue;
      }
      if (c === '&' && src.charAt(i + 1) !== '>') {
        const end = i;
        i++;
        if (src.charAt(i) === '&') i++;
        closeCmd(end, true);
        continue;
      }
      if (c === '|') {
        const end = i;
        const isPipe = src.charAt(end + 1) !== '|'; // `|` / `|&` stay in the same pipeline; `||` does not
        i++;
        if (src.charAt(i) === '|' || src.charAt(i) === '&') i++;
        closeCmd(end, !isPipe);
        continue;
      }
      if (c === '(' || c === ')') {
        const end = i;
        i++;
        closeCmd(end, true);
        continue;
      }
      if (c === '<' || c === '>' || c === '&') {
        readRedir();
        continue;
      }
      startWord();
      // fall through to the "inside word" handling below
    }

    // ---- inside word ----
    if (OP_CHARS.has(c)) {
      // An unquoted separator ends the current word
      const sg = curSeg();
      const digits = /^[0-9]+$/.test(segs.map((s) => s.text).join('') + (sg ? sg.text : ''));
      endWord();
      const cc = curCmd();
      if (digits && (c === '<' || c === '>') && cc) cc.words.pop(); // fd prefix like 2>
      continue;
    }
    if (c === "'") {
      startWord();
      const j = src.indexOf("'", i + 1);
      const end = j < 0 ? n : j;
      add('single', src.slice(i + 1, end));
      i = j < 0 ? n : j + 1;
      continue;
    }
    if (c === '"') {
      startWord();
      i++;
      while (i < n && src.charAt(i) !== '"') {
        const d = src.charAt(i);
        if (d === '\\' && backslashEscape && i + 1 < n && '$`"\\\n'.includes(src.charAt(i + 1))) {
          add('single', src.charAt(i + 1));
          i += 2;
          continue;
        }
        if (d === '$' && src.charAt(i + 1) === '(') {
          const r = scanBalanced(i + 1);
          if (src.charAt(i + 2) === '(') add('single', '0');
          else addSeg({ q: 'cmdsub', text: r.inner });
          i = r.end;
          continue;
        }
        if (d === '`' && posix) {
          const r = scanBacktick(i);
          addSeg({ q: 'backtick', text: r.inner });
          i = r.end;
          continue;
        }
        add('double', d);
        i++;
      }
      if (i < n) i++;
      continue;
    }
    if (c === '\\' && backslashEscape) {
      startWord();
      if (i + 1 < n) {
        if (src.charAt(i + 1) === '\n') i += 2; // line continuation
        else {
          add('single', src.charAt(i + 1)); // an escaped character is treated literally
          i += 2;
        }
      } else i++;
      continue;
    }
    if (c === '$' && src.charAt(i + 1) === '(') {
      startWord();
      const r = scanBalanced(i + 1);
      if (src.charAt(i + 2) === '(') add('single', '0'); // arithmetic expansion $(()), not a command
      else addSeg({ q: 'cmdsub', text: r.inner });
      i = r.end;
      continue;
    }
    if (c === '`' && posix) {
      startWord();
      const r = scanBacktick(i);
      addSeg({ q: 'backtick', text: r.inner });
      i = r.end;
      continue;
    }
    startWord();
    add('none', c);
    i++;
  }
  endWord();
  closeCmd(n, true);
  return cmds.filter((c) => c.words.length > 0);
}
