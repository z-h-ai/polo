/**
 * Literal path designation (Spec rule 10) —「用户消息里字面提到路径 → 免问」判定器。
 *
 * 移植自仓库外原型 `/tmp/auth-batch/proto/designation/designation.ts` 的「推荐口径」：
 * 原型里的六处修正（孪生路径、混排名字、上级后粘文字、尾斜杠、环境变量写法、`}` 算终点）
 * 在这里是固定行为，不再带对照开关。探针集原样放在
 * `__tests__/fixtures/literal-designation-probes.json`（417 条）。
 *
 * 做法：目标路径归一 → 从目标本身逐级向上枚举祖先（不含主目录及其上级）→ 每个祖先
 * 生成几种等价写法（绝对路径、`~/…`、homeReal 写法、`$HOME/…`、`${HOME}/…`、
 * `%USERPROFILE%\…`，Windows 下再各加一个反斜杠形式）→ 在调用方给的用户消息里做
 * 字符串包含 + 边界判断。不分词、不产出「路径词」、不猜自然语言。
 *
 * 调用方约定（本模块是纯函数、零 IO，这些检查都在调用方）：
 * - `texts` 只放用户本人发的消息原文，按时间升序。窗口取最近 20 条、单条超过 64k 截断——
 *   窗口由调用方维护，本模块不关心条数。
 * - `homeReal`（macOS 上通常是 `realpath(homedir())`，即 `/System/Volumes/Data/Users/<u>`）
 *   由调用方传入且应当总是传：不传则主目录的另一种写法不受保护。
 * - 目标路径先由调用方展开成绝对路径再传入：相对写法一律返回 none（宁可多问一次）。
 * - `structuralRoots`（附件路径、工作目录、会话目录、本项目目录）里等于主目录或其上级的
 *   来源一律忽略：主目录本身及其上级永不免问，对结构化来源同样适用。
 * - 「上级后粘文字」仍算出现的位置由 `opts.looseAncestors` 注入（归一化绝对路径，
 *   默认清单用 `defaultLooseAncestors` 构造）；外接卷本身（`/Volumes/<卷>`）
 *   按推荐口径固定保持宽松。本模块不另立一份个人文件夹清单。
 * - 本函数不抛异常：内部出错返回 `via: 'none'`（方向是多问一次，不是漏问）；
 *   `ctx` 异常（如缺 `platform`）按 Linux 处理，即大小写敏感，最严。
 *
 * 缓存：`prepareContext` 返回的预备上下文就是消息归一结果（NFC + 大小写折叠）的缓存对象，
 * 按消息原文缓存；把它放进会话对象由调用方持有，跨轮调用 `prepareContext` 时作为
 * `previous` 传回，已见过的消息原文不会重复归一。`isDesignated` 既可以直接吃原始
 * `DesignationContext`，也可以吃预备上下文（后者省去每轮重复归一）。
 */

export type DesignationPlatform = 'darwin' | 'win32' | 'linux';
export type DesignationVia = 'structural' | 'message' | 'none';

export interface DesignationContext {
  platform: DesignationPlatform;
  /** 展开后的主目录，如 /Users/wia 或 C:/Users/wia */
  home: string;
  /** realpath（macOS 上通常是 /System/Volumes/Data/Users/wia）。不传则主目录的另一种写法不受保护。 */
  homeReal?: string;
  /** 最近若干条「用户自己发的」消息原文，按时间升序（窗口由调用方维护，见文件头） */
  texts: string[];
  /** 结构化来源：附件路径、工作目录、会话目录、本项目目录（已展开） */
  structuralRoots?: string[];
}

export interface DesignationOptions {
  /**
   * 「上级后粘文字」仍算出现的上级（归一化绝对路径），如桌面/文稿/下载三个个人文件夹
   * （`defaultLooseAncestors` 构造）。外接卷本身固定保持宽松，不在此列。
   */
  looseAncestors?: string[];
  /**
   * POO-425（Q1 裁决）：上级枚举的下限（「位置根」，归一化绝对路径）。严格高于它的
   * 祖先一律不枚举——`app_folder` 目标传应用根、`other_project` 目标传项目目录后，
   * 用户消息里提到清单父目录（`~/Library/Containers`、`~/Documents`、`~/Polo` …）
   * 不再免问其下某个应用/项目。位置根本身仍算一级（提到应用根本身 → 其下文件免问）。
   * 目标不在 floor 之下时 floor 被忽略（行为与不传一致）。
   */
  floor?: string;
}

/** `defaultLooseAncestors` 的入参形状。 */
export interface DefaultLooseAncestorsInput {
  /** 预留给未来按平台分化清单（与规则 02 的个人文件夹清单对齐）；当前三个名称在三个平台一致 */
  platform: DesignationPlatform;
  /** 展开后的主目录 */
  home: string;
}

export interface DesignationResult {
  designated: boolean;
  via: DesignationVia;
  /** 命中的字面串（消息里原样的大小写）；结构化命中时是归一化后的来源根 */
  matched?: string;
  /** 命中的归一化位置（目标本身或某一级祖先，保留原大小写）；结构化命中时是来源根。免问的位置就是它。 */
  ancestor?: string;
  /** 命中第几条消息（过滤掉非字符串项后的有效消息下标） */
  messageIndex?: number;
  /** via=none 时的原因，便于调试 */
  reason?: string;
}

/** `defaultLooseAncestors`：三个个人文件夹（Desktop / Documents / Downloads）的绝对路径。
 *  名称与 `local-access-scope.ts` 的 PERSONAL_FOLDER_NAMES 一致；接入方（U5a）也可以传
 *  自己按规则 02 集中的清单。返回的是归一化绝对路径（正斜杠）。 */
export function defaultLooseAncestors({ home }: DefaultLooseAncestorsInput): string[] {
  const h = typeof home === 'string' ? home : '';
  if (!h) return [];
  return ['Desktop', 'Documents', 'Downloads'].map((name) => `${h}/${name}`);
}

const NONE_REASONS = {
  notString: 'target-not-a-string',
  notAbsolute: 'target-not-absolute（相对路径请由调用方先按会话 cwd 展开）',
  homeOrAbove: 'target-is-home-or-its-ancestor（永不免问）',
  noAncestor: 'no-matchable-ancestor',
  notFound: 'not-found-in-recent-user-messages',
} as const;

// ───────────────────────── 字符类别 ─────────────────────────

const isAsciiAlnum = (c: string): boolean => {
  const k = c.charCodeAt(0);
  return (k >= 48 && k <= 57) || (k >= 65 && k <= 90) || (k >= 97 && k <= 122);
};
const isNonAscii = (c: string): boolean => c.charCodeAt(0) >= 128;
/** 空白：ASCII 空白 + 非 ASCII 的 Unicode 空白（全角空格、NBSP 等） */
const isSpace = (c: string): boolean => {
  const k = c.charCodeAt(0);
  if (k === 32 || (k >= 9 && k <= 13)) return true;
  return k >= 128 && /\s/u.test(c);
};
/** 路径还会往下续的字符（Spec 规则 10 的终点边界定义，另加 Windows 的反斜杠） */
const isContinuation = (c: string): boolean =>
  isAsciiAlnum(c) || c === '/' || c === '\\' || c === '.' || c === '_' || c === '-' || c === '$' || c === '{' || c === '}';
/** 这些 ASCII 标点算路径字符，不能当起点边界 */
const ASCII_PATH_PUNCT = new Set(['/', '\\', '.', '_', '-', '~', '$', '%']);
const isStartPathChar = (c: string): boolean => isAsciiAlnum(c) || ASCII_PATH_PUNCT.has(c);
/** 句读：出现即终点，不会是名字的一部分 */
const CLAUSE = new Set(['，', '。', '；', '：', '！', '？', '、']);
/** 尾斜杠之后允许紧跟的非 ASCII 字符：句读 + 收尾的全角括号引号 */
const CJK_CLOSERS = new Set(['）', '】', '」', '』', '》', '〉', '”', '’']);
/** ASCII 开括号 */
const OPEN_BRACKET: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

/**
 * 大小写折叠（macOS/Windows 用）。要求长度不变，这样才能用折叠后文本的下标去切原文。
 * 纯 ASCII 直接 toLowerCase；遇到折叠后长度会变的码点（如 U+0130）原样保留。
 */
function foldCase(s: string): string {
  let hasUpper = false;
  let hasNonAscii = false;
  for (let i = 0; i < s.length; i++) {
    const k = s.charCodeAt(i);
    if (k >= 65 && k <= 90) hasUpper = true;
    else if (k >= 128) hasNonAscii = true;
  }
  if (!hasUpper && !hasNonAscii) return s;
  if (!hasNonAscii) return s.toLowerCase();
  let out = '';
  let changed = false;
  for (const ch of s) {
    const lo = ch.toLowerCase();
    if (lo.length === ch.length) {
      if (lo !== ch) changed = true;
      out += lo;
    } else {
      out += ch;
    }
  }
  return changed ? out : s;
}

// ───────────────────────── 路径归一 ─────────────────────────

const stripOneQuotePair = (s: string): string => {
  if (s.length >= 2) {
    const a = s[0];
    const b = s[s.length - 1];
    if ((a === '"' && b === '"') || (a === "'" && b === "'") || (a === '`' && b === '`')) return s.slice(1, -1).trim();
  }
  return s;
};

/** 只在开头展开主目录的各种写法：~、~/、$HOME、${HOME}、%USERPROFILE%、%HOMEDRIVE%%HOMEPATH%（home 需已归一） */
function expandHomeSpellings(s: string, home: string): string {
  if (!home) return s;
  let m = /^%USERPROFILE%(?=$|\/)/i.exec(s);
  if (m) return home + s.slice(m[0].length);
  m = /^%HOMEDRIVE%%HOMEPATH%(?=$|\/)/i.exec(s);
  if (m && /^[A-Za-z]:\//.test(home)) return home + s.slice(m[0].length);
  m = /^\$\{HOME\}(?=$|\/)/.exec(s);
  if (m) return home + s.slice(m[0].length);
  m = /^\$HOME(?![A-Za-z0-9_])/.exec(s);
  if (m) return home + s.slice(m[0].length);
  if (s === '~') return home;
  if (s.startsWith('~/')) return home + s.slice(1);
  return s;
}

/** NFC、去首尾空白与包裹引号、反斜杠转正斜杠、展开主目录写法、折叠 ./..、去尾斜杠。大小写保持原样。 */
function normalizeLexical(raw: string, home: string): { path: string; absolute: boolean } {
  let s = raw.normalize('NFC').trim();
  s = stripOneQuotePair(s);
  if (!s) return { path: '', absolute: false };
  // Windows 长路径前缀：\\?\C:\… → C:\…，\\?\UNC\server\share\… → \\server\share\…
  s = /^\\\\\?\\UNC\\/i.test(s) ? s.slice(6) : s.replace(/^\\\\\?\\/, '');
  const unc = /^[\\/]{2}[^\\/]/.test(s);
  s = s.replace(/\\/g, '/');
  if (unc) s = s.slice(1);
  s = expandHomeSpellings(s, home);
  const driveM = /^([A-Za-z]:)(\/|$)/.exec(s);
  const drive = driveM ? (driveM[1] ?? '') : '';
  const body = drive ? s.slice(drive.length) : s;
  const absolute = body.startsWith('/');
  const out: string[] = [];
  for (const seg of body.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (out.length && out[out.length - 1] !== '..') out.pop();
      else if (!absolute) out.push('..');
      continue;
    }
    out.push(seg);
  }
  let path = drive + (absolute ? '/' : '') + out.join('/');
  if (absolute && out.length === 0) path = drive ? drive + '/' : '/';
  if (unc) path = '/' + path;
  return { path, absolute: absolute && !(unc && out.length === 0) };
}

const isAbsPath = (p: string): boolean => p.startsWith('/') || /^[A-Za-z]:\//.test(p);

/** 上一级。'C:/x' → 'C:/'，'/x' → '/'；'/'、'C:/' 原样返回（调用方靠相等判断停下）。 */
function parentOf(p: string): string {
  if (p === '/' || /^[A-Za-z]:\/$/.test(p)) return p;
  const k = p.lastIndexOf('/');
  if (k < 0) return p;
  if (k === 0) return '/';
  if (k === 2 && p[1] === ':') return p.slice(0, 3);
  return p.slice(0, k);
}

/** 根下第几级：非空路径段数，不计盘符。'/Volumes/USB' → 2，'/tmp' → 1，'C:/资料/报表.xlsx' → 2，'//server/share' → 2。 */
function depthOf(p: string): number {
  let n = 0;
  for (const seg of p.replace(/^[A-Za-z]:(?=\/)/, '').split('/')) if (seg) n++;
  return n;
}

function addSelfAndAncestors(p: string, into: Set<string>): void {
  let cur = p;
  for (;;) {
    into.add(cur);
    const parent = parentOf(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

// ───────────────────────── 预处理上下文 ─────────────────────────

const PREPARED: unique symbol = Symbol('DesignationPrepared');

/** 一个位置：key 用于比较（已折叠），display 保留原大小写 */
interface Pos {
  key: string;
  display: string;
}

/** 单条消息的归一结果：NFC 原文与 NFC + 折叠文本，按消息原文缓存 */
interface PreparedText {
  nfc: string;
  ci: string;
}

/** 按原文缓存的消息条数上限；超出整体清空（原型的模块级缓存口径，落成会话内缓存） */
const PREPARED_TEXT_MEMO_CAP = 2000;

/**
 * 预处理上下文：消息归一结果（NFC + 大小写折叠）按原文缓存在 `textMemo` 里，
 * 由调用方放进会话对象持有；跨轮把上一次的结果作为 `prepareContext` 的 `previous`
 * 传回即可复用缓存，同一批消息只归一一次。
 */
export interface PreparedDesignationContext {
  [PREPARED]: true;
  /** 原始 ctx，供 isDesignated 在选项不一致时重新预备 */
  ctx: DesignationContext;
  /** 预备时用的选项（isDesignated 靠引用相等决定能否复用） */
  opts: Readonly<DesignationOptions>;
  /** 消息归一结果的按原文缓存（跨轮复用） */
  textMemo: Map<string, PreparedText>;
  platform: DesignationPlatform;
  win32: boolean;
  /** 大小写折叠函数（Linux 为恒等） */
  fold: (s: string) => string;
  /** 归一化（未折叠）的 home，用于展开目标里的 ~ 等 */
  home: string;
  /** 两种主目录写法：[home, homeReal]（去重，只留绝对路径） */
  homes: Pos[];
  /** 永不免问的位置：两种主目录写法各自及其全部上级（/Users、/、C:/、/System/Volumes/Data…）。key 域。 */
  never: Set<string>;
  /** 归一化 + 折叠 + 归到 home 写法后的结构化来源（已剔除 never） */
  roots: Pos[];
  /** 「上级后粘文字」仍算出现的上级（key 域），来自 opts.looseAncestors */
  lenient: string[];
  /** POO-425（Q1）：上级枚举下限（位置根，key 域）；目标不在其下时为 null */
  floor: string | null;
  /** 每条消息的 NFC 原文 */
  nfc: string[];
  /** 每条消息的 NFC + 折叠文本，查找在这里做 */
  hay: string[];
}

function prepText(memo: Map<string, PreparedText>, t: string): PreparedText {
  let e = memo.get(t);
  if (!e) {
    if (memo.size >= PREPARED_TEXT_MEMO_CAP) memo.clear();
    const nfc = t.normalize('NFC');
    e = { nfc, ci: foldCase(nfc) };
    memo.set(t, e);
  }
  return e;
}

const DEFAULT_OPTIONS: Readonly<DesignationOptions> = Object.freeze({});

function resolvedOptions(opts?: DesignationOptions): Readonly<DesignationOptions> {
  return opts === undefined ? DEFAULT_OPTIONS : Object.freeze({ ...opts });
}

/**
 * 预处理上下文：把平台判定、主目录写法、永不免问集合、结构化来源、宽松上级清单和
 * 消息归一结果一次算好。`previous` 传上一轮的预备上下文以复用按原文缓存的消息归一结果。
 */
export function prepareContext(
  ctx: DesignationContext,
  opts?: DesignationOptions,
  previous?: PreparedDesignationContext,
): PreparedDesignationContext {
  const resolved = resolvedOptions(opts);
  const memo = previous?.textMemo ?? new Map<string, PreparedText>();
  const rawPlatform = ctx?.platform;
  const platform: DesignationPlatform = rawPlatform === 'win32' || rawPlatform === 'darwin' ? rawPlatform : 'linux';
  const win32 = platform === 'win32';
  const fold = platform === 'linux' ? (s: string) => s : foldCase;
  const pos = (display: string): Pos => ({ key: fold(display), display });
  const home = normalizeLexical(String(ctx?.home ?? ''), '').path;
  const homeReal = ctx?.homeReal ? normalizeLexical(String(ctx.homeReal), '').path : '';
  const seen = new Set<string>();
  const homes: Pos[] = [];
  for (const h of [home, homeReal]) {
    if (!isAbsPath(h)) continue;
    const p = pos(h);
    if (seen.has(p.key)) continue;
    seen.add(p.key);
    homes.push(p);
  }
  const never = new Set<string>();
  for (const h of homes) addSelfAndAncestors(h.key, never);

  /** homeReal 写法统一成 home 写法：返回同长度的 [key, display] */
  const aliasPos = (key: string, display: string): Pos => {
    const main = homes[0];
    const real = homes[1];
    if (main && real && key.startsWith(real.key + '/')) {
      return { key: main.key + key.slice(real.key.length), display: main.display + display.slice(real.key.length) };
    }
    return { key, display };
  };

  const roots: Pos[] = [];
  for (const r of ctx?.structuralRoots ?? []) {
    if (typeof r !== 'string') continue;
    const n = normalizeLexical(r, home);
    if (!n.absolute) continue;
    const f = aliasPos(fold(n.path), n.path);
    if (never.has(f.key)) continue; // 主目录本身及其上级不能当免问来源
    roots.push(f);
  }

  const lenient: string[] = [];
  const loose = Array.isArray(resolved.looseAncestors) ? resolved.looseAncestors : [];
  for (const raw of loose) {
    if (typeof raw !== 'string') continue;
    const n = normalizeLexical(raw, home);
    if (!n.absolute) continue;
    const f = aliasPos(fold(n.path), n.path);
    if (!lenient.includes(f.key)) lenient.push(f.key);
  }

  // POO-425（Q1）：上级枚举下限。位置根本身不能是主目录或其上级（那等于放行整盘），
  // 目标是否在它之下在枚举时判断——floor 不匹配时按不传处理。
  let floor: string | null = null;
  if (typeof resolved.floor === 'string' && resolved.floor) {
    const n = normalizeLexical(resolved.floor, home);
    if (n.absolute && !never.has(fold(n.path))) floor = fold(n.path);
  }

  const nfc: string[] = [];
  const hay: string[] = [];
  for (const t of ctx?.texts ?? []) {
    if (typeof t !== 'string' || t.length === 0) continue;
    const p = prepText(memo, t);
    nfc.push(p.nfc);
    hay.push(fold === foldCase ? p.ci : p.nfc); // 直接用缓存里折叠好的结果，不重算
  }

  return { [PREPARED]: true, ctx, opts: resolved, textMemo: memo, platform, win32, fold, home, homes, never, roots, lenient, floor, nfc, hay };
}

// ───────────────────────── 祖先与变体 ─────────────────────────

/**
 * 从目标本身开始逐级向上：目标本身总是算一级；往上到（不含）主目录为止；主目录之外的目标向上到根下第二级为止。
 * `floor`（POO-425 Q1，key 域）给定时，枚举到位置根为止——严格高于位置根的祖先不产出；
 * 目标不在 floor 之下时 floor 不生效（行为与不传一致）。
 * 返回同长度的 [key, display]，display 保留目标里的原大小写。
 */
function enumerateAncestors(target: Pos, never: Set<string>, floor: string | null = null, max = 32): Pos[] {
  const out: Pos[] = [];
  let cur = target;
  const floorApplies = floor !== null && (cur.key === floor || cur.key.startsWith(floor + '/'));
  for (let n = 0; n < max; n++) {
    if (never.has(cur.key)) break;
    out.push(cur);
    if (floorApplies && cur.key === floor) break; // 位置根仍算一级；严格高于它的不再枚举
    const parentKey = parentOf(cur.key);
    if (parentKey === cur.key || depthOf(parentKey) < 2) break; // 盘根 / 根 / 根下第一级不再作为可匹配的上级
    cur = { key: parentKey, display: parentOf(cur.display) };
  }
  return out;
}

/** 一个祖先的等价写法（均已折叠）。 */
function variantsOf(ancestor: Pos, env: PreparedDesignationContext): string[] {
  const slashForms: string[] = [ancestor.key];
  for (const h of env.homes) {
    if (!ancestor.key.startsWith(h.key + '/')) continue;
    const rel = ancestor.key.slice(h.key.length + 1);
    slashForms.push('~/' + rel);
    for (const other of env.homes) if (other !== h) slashForms.push(other.key + '/' + rel);
    // 变体要与消息落在同一个折叠域里（大小写不敏感平台消息已折叠成小写）
    if (env.platform === 'win32') slashForms.push(env.fold('%USERPROFILE%/' + rel));
    else slashForms.push(env.fold('$HOME/' + rel), env.fold('${HOME}/' + rel));
    break;
  }
  const out: string[] = [];
  for (const v of slashForms) {
    out.push(v);
    if (env.win32) out.push(v.replaceAll('/', '\\')); // 消息文本不转斜杠，所以反斜杠写法要单独作为变体
  }
  return [...new Set(out)];
}

const isHomeSpelling = (v: string): boolean => v[0] === '~' || v[0] === '$' || v[0] === '%';

// ───────────────────────── 边界判断 ─────────────────────────

/** j 处的斜杠是不是「一条更长路径」里的分隔符。 */
function isPathSeparatorAt(hay: string, j: number, env: PreparedDesignationContext): boolean {
  if (j === 0) return true; // 空白段以 / 开头：绝对路径的起点
  const p = hay[j - 1];
  if (p === undefined) return false;
  if (isNonAscii(p)) return false; // 中文紧挨着的斜杠：是/否、新增/修改 这类复合词，不是路径
  if (p === '/' || p === ':' || (env.win32 && p === '\\')) return false; // file://… 这类 URL 写法里的斜杠
  return true;
}

/** i 处的绝对写法，往前（到本空白段开头）是否还有一条更长路径的分隔符。 */
function isSuffixOfLongerPath(hay: string, i: number, env: PreparedDesignationContext): boolean {
  for (let j = i - 1; j >= 0; j--) {
    const ch = hay[j];
    if (ch === undefined || isSpace(ch)) return false;
    if ((ch === '/' || (env.win32 && ch === '\\')) && isPathSeparatorAt(hay, j, env)) return true;
  }
  return false;
}

/** 起点边界：命中处的前一个字符。孪生修正固定开启：绝对写法不能是同一空白段里一条更长路径的尾巴。 */
function startBoundaryOk(hay: string, i: number, v: string, env: PreparedDesignationContext): boolean {
  if (i === 0) return true;
  const c = hay[i - 1];
  if (c === undefined) return false;
  if (isSpace(c)) return true;
  const absolute = !isHomeSpelling(v);
  if (!absolute) {
    // `~/…` 等主目录写法：前一个字符不能是路径字符（字母数字、/ \ . _ - ~ $ %），其余 ASCII 标点与任意非 ASCII 字符都算边界
    return !isStartPathChar(c);
  }
  // 绝对写法：同一条，只是把 / 交给下面判断（file:///… 的斜杠不是路径分隔符）
  if (isStartPathChar(c) && c !== '/') return false;
  // 紧挨着的 ASCII 开括号一定是分组标点，不可能是更长路径的名字的一部分：(…)and(/Users/…)、[t](/Users/…)
  if (OPEN_BRACKET[c]) return true;
  return !isSuffixOfLongerPath(hay, i, env);
}

/** 从 m 处的一个 ASCII 开括号起，跳过整组括号，返回右括号之后的下标；不配对返回 -1。 */
function skipBracketGroup(hay: string, m: number): number {
  const close = OPEN_BRACKET[hay[m] ?? ''];
  let depth = 0;
  for (let k = m; k < hay.length; k++) {
    const ch = hay[k];
    if (ch === undefined) return -1;
    if (OPEN_BRACKET[ch]) {
      if (ch === hay[m]) depth++;
    } else if (ch === close) {
      depth--;
      if (depth === 0) return k + 1;
    }
  }
  return -1;
}

/**
 * 终点位置 j 上的字符，会不会其实还在同一个名字里（名字还没写完）。
 * 只看两种确凿的「名字在续」：中文段（可再跟一组 ASCII 括号）之后是 `/`+字母数字，或 `.扩展名`。
 */
function nameContinuesAfter(hay: string, j: number): boolean {
  const c = hay[j];
  if (c === undefined || isSpace(c) || CLAUSE.has(c)) return false; // 空白、句读：一定是终点
  let m = j;
  if (isNonAscii(c)) {
    while (m < hay.length && isNonAscii(hay[m] ?? '')) m++;
  }
  if (OPEN_BRACKET[hay[m] ?? '']) {
    const after = skipBracketGroup(hay, m);
    if (after < 0) return false; // 括号不配对：当终点
    m = after;
  }
  if (m >= hay.length) return false;
  let k = m;
  while (hay[k] === '/') k++;
  if (k > m) return isAsciiAlnum(hay[k] ?? '') || hay[k] === '.' || hay[k] === '~' || hay[k] === '$';
  if (hay[k] === '.') return isAsciiAlnum(hay[k + 1] ?? ''); // 报告终稿.pdf
  return false;
}

/** 尾斜杠之后允许紧跟的 ASCII 字符（白名单）：只会收尾或停顿，不会开头一个路径段。 */
const SLASH_TAIL_ASCII = new Set([',', ';', ':', '!', '?', ')', ']', '}', '>', '"', "'", '`', '|', '&', '=', '<']);

/** 尾斜杠之后允许紧跟什么：文本结尾、空白、上面这组 ASCII 标点、句读、收尾的全角括号引号。start 是变体起点。 */
function slashTailOk(hay: string, j: number, start: number): boolean {
  if (j >= hay.length) return true;
  const c = hay[j];
  if (c === undefined) return true;
  if (isSpace(c)) return true;
  if (isNonAscii(c)) return CLAUSE.has(c) || CJK_CLOSERS.has(c);
  if (c === '"' || c === "'" || c === '`') return start > 0 && hay[start - 1] === c; // "…/" 的收尾引号：同一个引号在变体前开着
  return SLASH_TAIL_ASCII.has(c);
}

/** j 处是不是「文字」：非 ASCII 且既不是标点也不是空白（汉字、假名、韩文、西里尔字母、emoji、全角字母数字……）。 */
function isNonAsciiTextChar(hay: string, j: number): boolean {
  const c = hay[j];
  if (c === undefined || !isNonAscii(c)) return false;
  const code = hay.codePointAt(j);
  if (code === undefined) return false;
  return !/[\p{P}\p{Z}]/u.test(String.fromCodePoint(code));
}

/** 这个上级是否保持宽松：「上级后粘文字」仍算出现——opts.looseAncestors 注入的清单，或外接卷本身（/Volumes/<卷>）。 */
function isLenientAncestor(key: string, env: PreparedDesignationContext): boolean {
  return env.lenient.includes(key) || /^\/volumes\/[^/]+$/.test(key);
}

/**
 * 终点边界：命中处的后一个字符（j = 命中结束处，start = 命中起点）。
 * 上级粘文字与混排名字两处修正只对「上级」变体生效（isAncestor）：它们要防的是混排名字/粘着的中文放开上级目录；
 * 用在目标本身上会把「a.pdf和/Users/…」里用户亲手写的 a.pdf 也判掉，代价太大。
 * 推荐口径固定行为：尾斜杠算出现（斜杠后只能紧跟停顿/空白/收尾括号引号）；紧跟的 `}` 算终点。
 */
function endBoundaryOk(hay: string, j: number, start: number, isAncestor: boolean, lenient: boolean, env: PreparedDesignationContext): boolean {
  if (j >= hay.length) return true;
  const c = hay[j];
  if (c === undefined) return true;
  if (c === '/' || (env.win32 && c === '\\')) {
    return slashTailOk(hay, j + 1, start); // 目录写法带尾斜杠：斜杠之后只能紧跟停顿/空白/收尾的括号引号
  }
  if (isContinuation(c)) return c === '}'; // 续接字符一律不是终点，唯一的例外是闭花括号
  if (isAncestor && !lenient && isNonAsciiTextChar(hay, j)) return false; // 上级后面直接粘着文字：不算这个上级出现
  return !(isAncestor && nameContinuesAfter(hay, j)); // 混排名字：中文段（可再跟一组括号）之后名字还在续
}

/** 在 hay 里找 v 的第一处「字面出现」（包含 + 两侧边界都过）。 */
function findLiteral(hay: string, v: string, isAncestor: boolean, lenient: boolean, env: PreparedDesignationContext): number {
  for (let i = hay.indexOf(v); i !== -1; i = hay.indexOf(v, i + 1)) {
    if (startBoundaryOk(hay, i, v, env) && endBoundaryOk(hay, i + v.length, i, isAncestor, lenient, env)) return i;
  }
  return -1;
}

// ───────────────────────── 入口 ─────────────────────────

const isPrepared = (x: unknown): x is PreparedDesignationContext =>
  !!x && typeof x === 'object' && (x as Partial<PreparedDesignationContext>)[PREPARED] === true;

/** 把归一化后的目标统一成 home 写法（data 卷写法 → home 写法），返回同长度的 [key, display]。 */
function canonicalize(path: string, env: PreparedDesignationContext): Pos {
  const main = env.homes[0];
  const real = env.homes[1];
  const key = env.fold(path);
  if (main && real && key.startsWith(real.key + '/')) {
    return { key: main.key + key.slice(real.key.length), display: main.display + path.slice(real.key.length) };
  }
  return { key, display: path };
}

/**
 * 本次要访问的 targetPath 是否「用户指给它」（Spec 规则 10）。
 * - via='structural'：目标在任一 structuralRoots 之下（含相等）。
 * - via='message'：目标本身或某一级祖先的字面写法出现在调用方给的用户消息里。
 * - via='none'：都不满足。主目录本身及其上级永远是 none。
 * 不抛异常：内部出错返回 via='none'；`ctx` 异常按 Linux（大小写敏感）处理。
 */
export function isDesignated(
  targetPath: string,
  ctx: DesignationContext | PreparedDesignationContext,
  opts?: DesignationOptions,
): DesignationResult {
  try {
    const resolved = resolvedOptions(opts);
    const env = isPrepared(ctx)
      ? ctx.opts === resolved
        ? ctx
        : prepareContext(ctx.ctx, opts, ctx)
      : prepareContext(ctx, opts);
    const none = (reason: string): DesignationResult => ({ designated: false, via: 'none', reason });

    // 1. 目标归一
    if (typeof targetPath !== 'string') return none(NONE_REASONS.notString);
    const n = normalizeLexical(targetPath, env.home);
    if (!n.absolute) return none(NONE_REASONS.notAbsolute);
    const target = canonicalize(n.path, env);
    if (env.never.has(target.key) || depthOf(target.key) === 0) return none(NONE_REASONS.homeOrAbove); // 盘根、/ 同样永不免问

    // 2. 结构化来源
    for (const r of env.roots) {
      if (target.key === r.key || target.key.startsWith(r.key + '/')) {
        return { designated: true, via: 'structural', matched: r.display, ancestor: r.display };
      }
    }

    // 3. 祖先枚举 → 变体 → 消息里字面查找（祖先从深到浅，消息从新到旧）
    const ancestors = enumerateAncestors(target, env.never, env.floor);
    if (ancestors.length === 0) return none(NONE_REASONS.noAncestor);
    for (const ancestor of ancestors) {
      for (const v of variantsOf(ancestor, env)) {
        for (let k = env.hay.length - 1; k >= 0; k--) {
          const i = findLiteral(env.hay[k] ?? '', v, ancestor !== ancestors[0], isLenientAncestor(ancestor.key, env), env);
          if (i >= 0) {
            // foldCase 长度不变，所以折叠文本的下标可以直接切 NFC 原文
            return { designated: true, via: 'message', matched: env.nfc[k]?.slice(i, i + v.length), ancestor: ancestor.display, messageIndex: k };
          }
        }
      }
    }
    return none(NONE_REASONS.notFound);
  } catch (error) {
    // 出错不免问（方向是多问一次，不是漏问），与护栏「内部出错放行」的口径相反
    return { designated: false, via: 'none', reason: `internal-error: ${String((error as Error)?.message ?? error)}` };
  }
}
