/**
 * POO-425 (U1, design point h): 「别的软件的资料」 static catalog — chat apps,
 * mail, browsers, cloud drives, and OS credential stores that must ask before
 * access (spec rule 02). Pure data + pure matcher.
 *
 * BEST-EFFORT STATIC CATALOG: entries are registered by their common default
 * storage locations and were NOT verified one by one on any machine. Unknown
 * locations fall outside the catalog (spec has accepted this limitation).
 *
 * The platform is an explicit parameter — the matcher never reads
 * `process.platform`, so all three platforms are testable on any dev machine.
 */

// ============================================================
// TYPES
// ============================================================

export type AppDataPlatform = 'darwin' | 'win32' | 'linux';

/** Display names for the card main sentence (i18n-safe: zh-Hans + en). */
export interface LocalizedLabel {
  'zh-Hans': string;
  en: string;
}

export interface AppDataLocationEntry {
  platform: AppDataPlatform;
  /** Catalog root in `~/…` notation; `~` = the user's home. */
  root: string;
  /** true → the NEXT-level child directory under `root` is the grant root and card subject (e.g. one app's container). */
  perChild?: boolean;
  /** Child names to exclude (perChild only). A child matches when its name equals an entry or starts with it — this keeps Polo AI itself (incl. dev-instance subfolders named `Polo AI …`) out of its own catalog. */
  exclude?: readonly string[];
  label: LocalizedLabel;
  /**
   * POO-425 (M5): stable display-name ID from the fixed set the renderers
   * resolve localized names from (mail, wechat, containers …). Absent for
   * unknown containers — those carry no `subject.appId`.
   */
  id?: string;
}

export interface AppDataMatchContext {
  platform: AppDataPlatform;
  /** The user's home directory (absolute). */
  home: string;
  /** Optional realpath of home; paths entering through it are rewritten to `home` first. */
  homeReal?: string;
}

export interface AppDataMatch {
  /** Grant root: normalized absolute path (perChild → the child directory). */
  root: string;
  /** Display name (perChild → resolved from the child name, see CONTAINER_DISPLAY_NAMES). */
  label: LocalizedLabel;
  /** POO-425 (M5): stable display-name ID; absent for unknown containers. */
  id?: string;
}

// ============================================================
// CATALOG (best-effort; see header comment)
// ============================================================

export const APP_DATA_LOCATIONS: readonly AppDataLocationEntry[] = [
  // --- macOS: app sandbox containers / cloud drive mounts (per-child) ---
  {
    platform: 'darwin',
    root: '~/Library/Containers',
    perChild: true,
    id: 'containers',
    label: { 'zh-Hans': '应用容器资料', en: 'App container data' },
  },
  {
    platform: 'darwin',
    root: '~/Library/Group Containers',
    perChild: true,
    id: 'groupContainers',
    label: { 'zh-Hans': '应用组容器资料', en: 'App group container data' },
  },
  {
    platform: 'darwin',
    root: '~/Library/CloudStorage',
    perChild: true,
    id: 'cloudStorage',
    label: { 'zh-Hans': '云盘资料', en: 'Cloud storage' },
  },
  {
    platform: 'darwin',
    root: '~/Library/Mobile Documents',
    perChild: true,
    id: 'icloud',
    label: { 'zh-Hans': 'iCloud 文件', en: 'iCloud documents' },
  },
  // --- macOS: whole-directory system/app libraries ---
  { platform: 'darwin', root: '~/Library/Mail', id: 'mail', label: { 'zh-Hans': '邮件', en: 'Mail' } },
  { platform: 'darwin', root: '~/Library/Messages', id: 'messages', label: { 'zh-Hans': '信息', en: 'Messages' } },
  { platform: 'darwin', root: '~/Library/Safari', id: 'safari', label: { 'zh-Hans': 'Safari', en: 'Safari' } },
  { platform: 'darwin', root: '~/Library/Cookies', id: 'cookies', label: { 'zh-Hans': 'Cookie 数据', en: 'Cookies' } },
  { platform: 'darwin', root: '~/Library/Keychains', id: 'keychains', label: { 'zh-Hans': '钥匙串', en: 'Keychains' } },
  { platform: 'darwin', root: '~/Library/Calendars', id: 'calendars', label: { 'zh-Hans': '日历', en: 'Calendars' } },
  {
    platform: 'darwin',
    root: '~/Library/Application Support',
    perChild: true,
    exclude: ['Polo AI'],
    id: 'appSupport',
    label: { 'zh-Hans': '应用资料', en: 'App data' },
  },
  // --- macOS: chat/office app folders under Documents ---
  { platform: 'darwin', root: '~/Documents/WXWork', id: 'wecom', label: { 'zh-Hans': '企业微信', en: 'WeCom' } },
  { platform: 'darwin', root: '~/Documents/DingTalk', id: 'dingtalk', label: { 'zh-Hans': '钉钉', en: 'DingTalk' } },

  // --- Windows: chat app folders ---
  { platform: 'win32', root: '~/Documents/WeChat Files', id: 'wechat', label: { 'zh-Hans': '微信', en: 'WeChat' } },
  { platform: 'win32', root: '~/Documents/xwechat_files', id: 'wechat', label: { 'zh-Hans': '微信', en: 'WeChat' } },
  { platform: 'win32', root: '~/Documents/Tencent Files', id: 'qq', label: { 'zh-Hans': 'QQ', en: 'QQ' } },
  { platform: 'win32', root: '~/Documents/WXWork', id: 'wecom', label: { 'zh-Hans': '企业微信', en: 'WeCom' } },
  { platform: 'win32', root: '~/Documents/DingTalk', id: 'dingtalk', label: { 'zh-Hans': '钉钉', en: 'DingTalk' } },
  // --- Windows: browser profiles ---
  {
    platform: 'win32',
    root: '~/AppData/Local/Google/Chrome/User Data',
    id: 'chrome',
    label: { 'zh-Hans': 'Chrome 浏览器资料', en: 'Chrome browser data' },
  },
  {
    platform: 'win32',
    root: '~/AppData/Local/Microsoft/Edge/User Data',
    id: 'edge',
    label: { 'zh-Hans': 'Edge 浏览器资料', en: 'Edge browser data' },
  },
  {
    platform: 'win32',
    root: '~/AppData/Local/Mozilla/Firefox/Profiles',
    id: 'firefox',
    label: { 'zh-Hans': 'Firefox 浏览器资料', en: 'Firefox browser data' },
  },
  // --- Windows: mail ---
  { platform: 'win32', root: '~/AppData/Roaming/Thunderbird', id: 'thunderbird', label: { 'zh-Hans': 'Thunderbird 邮件', en: 'Thunderbird mail' } },
  { platform: 'win32', root: '~/AppData/Local/Microsoft/Outlook', id: 'outlook', label: { 'zh-Hans': 'Outlook 邮件', en: 'Outlook mail' } },
  // --- Windows: OS credential stores ---
  {
    platform: 'win32',
    root: '~/AppData/Local/Microsoft/Credentials',
    id: 'winCredentials',
    label: { 'zh-Hans': 'Windows 凭据', en: 'Windows Credentials' },
  },
  {
    platform: 'win32',
    root: '~/AppData/Roaming/Microsoft/Credentials',
    id: 'winCredentials',
    label: { 'zh-Hans': 'Windows 凭据', en: 'Windows Credentials' },
  },
  {
    platform: 'win32',
    root: '~/AppData/Local/Microsoft/Vault',
    id: 'winVault',
    label: { 'zh-Hans': 'Windows 凭据保管库', en: 'Windows Vault' },
  },

  // --- Linux: browsers / mail ---
  { platform: 'linux', root: '~/.mozilla/firefox', id: 'firefox', label: { 'zh-Hans': 'Firefox 浏览器资料', en: 'Firefox browser data' } },
  { platform: 'linux', root: '~/.config/google-chrome', id: 'chrome', label: { 'zh-Hans': 'Chrome 浏览器资料', en: 'Chrome browser data' } },
  { platform: 'linux', root: '~/.config/chromium', id: 'chromium', label: { 'zh-Hans': 'Chromium 浏览器资料', en: 'Chromium browser data' } },
  { platform: 'linux', root: '~/.thunderbird', id: 'thunderbird', label: { 'zh-Hans': 'Thunderbird 邮件', en: 'Thunderbird mail' } },
  { platform: 'linux', root: '~/.config/evolution', id: 'evolution', label: { 'zh-Hans': 'Evolution 邮件', en: 'Evolution mail' } },
  { platform: 'linux', root: '~/.local/share/evolution', id: 'evolution', label: { 'zh-Hans': 'Evolution 邮件', en: 'Evolution mail' } },
];

// ============================================================
// CONTAINER ID → DISPLAY NAME
// ============================================================

/**
 * Well-known macOS container/bundle IDs. A per-child directory not found here
 * falls back to the raw directory name. `id` is the POO-425 (M5) stable
 * display-name ID; unknown containers carry none.
 */
export interface ContainerLabel extends LocalizedLabel {
  id: string;
}

export const CONTAINER_DISPLAY_NAMES: Readonly<Record<string, ContainerLabel>> = {
  'com.tencent.xinWeChat': { 'zh-Hans': '微信', en: 'WeChat', id: 'wechat' },
  'com.tencent.xinWeChatWork': { 'zh-Hans': '企业微信', en: 'WeCom', id: 'wecom' },
  'com.tencent.qq': { 'zh-Hans': 'QQ', en: 'QQ', id: 'qq' },
  'com.alibaba.DingTalk': { 'zh-Hans': '钉钉', en: 'DingTalk', id: 'dingtalk' },
  'DingTalk': { 'zh-Hans': '钉钉', en: 'DingTalk', id: 'dingtalk' },
  'com.apple.mail': { 'zh-Hans': '邮件', en: 'Mail', id: 'mail' },
  'com.apple.MobileSMS': { 'zh-Hans': '信息', en: 'Messages', id: 'messages' },
  'com.apple.Messages': { 'zh-Hans': '信息', en: 'Messages', id: 'messages' },
  'com.apple.Safari': { 'zh-Hans': 'Safari', en: 'Safari', id: 'safari' },
  'com.apple.Notes': { 'zh-Hans': '备忘录', en: 'Notes', id: 'notes' },
  'com.apple.Photos': { 'zh-Hans': '照片', en: 'Photos', id: 'photos' },
};

// ============================================================
// MATCHER
// ============================================================

function normalizeSlashes(p: string): string {
  return p.replace(/\\/g, '/');
}

/** Compare form: forward slashes, no trailing slash, case-folded when the platform folds. */
function toCompareForm(p: string, caseInsensitive: boolean): string {
  let out = normalizeSlashes(p).replace(/\/+$/, '');
  if (out === '') out = '/';
  return caseInsensitive ? out.toLowerCase() : out;
}

/** Expand an entry's `~/…` root against `home` and normalize it. */
function expandEntryRoot(root: string, home: string): string {
  const homeNorm = normalizeSlashes(home).replace(/\/+$/, '');
  if (root === '~') return homeNorm === '' ? '/' : homeNorm;
  if (root.startsWith('~/')) return `${homeNorm}/${root.slice(2)}`;
  return normalizeSlashes(root);
}

function childNameExcluded(entry: AppDataLocationEntry, childName: string, caseInsensitive: boolean): boolean {
  const list = entry.exclude;
  if (!list || list.length === 0) return false;
  const name = caseInsensitive ? childName.toLowerCase() : childName;
  return list.some((prefix) => {
    const foldedPrefix = caseInsensitive ? prefix.toLowerCase() : prefix;
    // Rule as written: the name EQUALS `Polo AI` or STARTS WITH `Polo AI`
    // (which also keeps dev-instance subfolders like `Polo AI 1` out).
    return name === foldedPrefix || name.startsWith(foldedPrefix);
  });
}

function labelForChildName(childName: string): LocalizedLabel {
  const known = CONTAINER_DISPLAY_NAMES[childName];
  if (known) return known;
  return { 'zh-Hans': childName, en: childName };
}

/** POO-425 (M5): the stable display-name ID of a container child, when known. */
function idForChildName(childName: string): string | undefined {
  return CONTAINER_DISPLAY_NAMES[childName]?.id;
}

/**
 * Match an absolute path against the catalog for the given platform.
 * Returns the grant root (normalized absolute; perChild → the next-level
 * child directory) plus its display name, or `null` when nothing matches.
 */
export function matchAppDataLocation(absPath: string, ctx: AppDataMatchContext): AppDataMatch | null {
  const caseInsensitive = ctx.platform !== 'linux';
  const homeNorm = normalizeSlashes(ctx.home).replace(/\/+$/, '');

  // True-case target used for the returned root; compare form used for matching.
  let targetTrue = normalizeSlashes(absPath).replace(/\/+$/, '');
  if (targetTrue === '') targetTrue = '/';
  // `~/`-prefixed input (defensive; callers normally pass absolute paths).
  if (targetTrue === '~') targetTrue = homeNorm;
  else if (targetTrue.startsWith('~/')) targetTrue = `${homeNorm}${targetTrue.slice(1)}`;
  // Paths entering through the home realpath are rewritten to `home` so both
  // spellings of the same directory match the catalog.
  if (ctx.homeReal) {
    const homeRealNorm = normalizeSlashes(ctx.homeReal).replace(/\/+$/, '');
    if (homeRealNorm !== '' && homeRealNorm !== homeNorm) {
      const realCompare = toCompareForm(targetTrue, caseInsensitive);
      const realPrefixCompare = toCompareForm(homeRealNorm, caseInsensitive);
      if (realCompare === realPrefixCompare || realCompare.startsWith(realPrefixCompare + '/')) {
        targetTrue = homeNorm + targetTrue.slice(homeRealNorm.length);
      }
    }
  }
  const targetCompare = toCompareForm(targetTrue, caseInsensitive);
  const targetSegments = targetTrue.split('/');

  for (const entry of APP_DATA_LOCATIONS) {
    if (entry.platform !== ctx.platform) continue;
    const rootTrue = expandEntryRoot(entry.root, ctx.home);
    const rootCompare = toCompareForm(rootTrue, caseInsensitive);
    if (rootCompare === '' || rootCompare === '/') continue;

    if (entry.perChild) {
      // The child directory under the catalog root is the grant root; the
      // catalog root itself has no single owner, so it does not match.
      if (!targetCompare.startsWith(rootCompare + '/')) continue;
      // Segment index of the first child under the root (both paths absolute).
      const rootSegmentCount = rootTrue.split('/').length;
      const childName = targetSegments[rootSegmentCount];
      if (childName === undefined || childName === '') continue;
      if (childNameExcluded(entry, childName, caseInsensitive)) continue;
      const id = idForChildName(childName);
      return {
        root: `${rootTrue}/${childName}`,
        label: labelForChildName(childName),
        ...(id ? { id } : {}),
      };
    }

    if (targetCompare !== rootCompare && !targetCompare.startsWith(rootCompare + '/')) continue;
    return { root: rootTrue, label: entry.label, ...(entry.id ? { id: entry.id } : {}) };
  }
  return null;
}
