/**
 * POO-425 (U1, design point h): 「别的软件的资料」 catalog matcher. The
 * platform is an explicit parameter, so all three platforms are exercised on
 * any dev machine.
 */
import { describe, it, expect } from 'bun:test';
import {
  APP_DATA_LOCATIONS,
  matchAppDataLocation,
  type AppDataMatchContext,
} from '../app-data-locations.ts';

const DARWIN: AppDataMatchContext = { platform: 'darwin', home: '/Users/alice' };
const WIN32: AppDataMatchContext = { platform: 'win32', home: 'C:\\Users\\Bob' };
const LINUX: AppDataMatchContext = { platform: 'linux', home: '/home/carol' };

describe('app data locations catalog', () => {
  it('registers entries for all three platforms', () => {
    expect(APP_DATA_LOCATIONS.some((entry) => entry.platform === 'darwin')).toBe(true);
    expect(APP_DATA_LOCATIONS.some((entry) => entry.platform === 'win32')).toBe(true);
    expect(APP_DATA_LOCATIONS.some((entry) => entry.platform === 'linux')).toBe(true);
  });
});

describe('matchAppDataLocation — darwin', () => {
  it('matches a container child as the grant root with its display name', () => {
    const match = matchAppDataLocation('/Users/alice/Library/Containers/com.tencent.xinWeChat/Data/Library/Message', DARWIN);
    expect(match).not.toBeNull();
    expect(match?.root).toBe('/Users/alice/Library/Containers/com.tencent.xinWeChat');
    expect(match?.label['zh-Hans']).toBe('微信');
    expect(match?.label.en).toBe('WeChat');
  });

  it('maps well-known container IDs and falls back to the directory name', () => {
    expect(matchAppDataLocation('/Users/alice/Library/Containers/com.apple.mail', DARWIN)?.label['zh-Hans']).toBe('邮件');
    const unknown = matchAppDataLocation('/Users/alice/Library/Containers/org.unknown.app/data.db', DARWIN);
    expect(unknown?.root).toBe('/Users/alice/Library/Containers/org.unknown.app');
    expect(unknown?.label).toEqual({ 'zh-Hans': 'org.unknown.app', en: 'org.unknown.app' });
  });

  it('takes the next-level child as the root for every perChild entry', () => {
    const cloud = matchAppDataLocation('/Users/alice/Library/CloudStorage/MyDrive/work/file.txt', DARWIN);
    expect(cloud?.root).toBe('/Users/alice/Library/CloudStorage/MyDrive');
    expect(cloud?.label).toEqual({ 'zh-Hans': 'MyDrive', en: 'MyDrive' });
    const group = matchAppDataLocation('/Users/alice/Library/Group Containers/group.com.apple.mail', DARWIN);
    expect(group?.root).toBe('/Users/alice/Library/Group Containers/group.com.apple.mail');
    const appSupport = matchAppDataLocation('/Users/alice/Library/Application Support/SomeApp/v2/cache.db', DARWIN);
    expect(appSupport?.root).toBe('/Users/alice/Library/Application Support/SomeApp');
    expect(appSupport?.label).toEqual({ 'zh-Hans': 'SomeApp', en: 'SomeApp' });
  });

  it('matches whole-directory entries themselves and their contents', () => {
    expect(matchAppDataLocation('/Users/alice/Library/Mail', DARWIN)?.root).toBe('/Users/alice/Library/Mail');
    const deep = matchAppDataLocation('/Users/alice/Library/Mail/V3/Mailboxes', DARWIN);
    expect(deep?.root).toBe('/Users/alice/Library/Mail');
    expect(deep?.label['zh-Hans']).toBe('邮件');
  });

  it('does not match Polo AI itself under Application Support (equal or prefixed names)', () => {
    expect(matchAppDataLocation('/Users/alice/Library/Application Support/Polo AI/config.json', DARWIN)).toBeNull();
    expect(matchAppDataLocation('/Users/alice/Library/Application Support/Polo AI', DARWIN)).toBeNull();
    // Dev instance subfolders named 「Polo AI …」 are excluded by the same rule.
    expect(matchAppDataLocation('/Users/alice/Library/Application Support/Polo AI 2/Cache', DARWIN)).toBeNull();
    // Sibling apps that merely contain the letters still match.
    expect(matchAppDataLocation('/Users/alice/Library/Application Support/PoloAIHelper/x', DARWIN)?.root).toBe(
      '/Users/alice/Library/Application Support/PoloAIHelper',
    );
  });

  it('does not match unrelated darwin paths', () => {
    expect(matchAppDataLocation('/Users/alice/Library/Preferences/com.foo.plist', DARWIN)).toBeNull();
    expect(matchAppDataLocation('/Users/alice/Downloads/file.txt', DARWIN)).toBeNull();
    expect(matchAppDataLocation('/Users/alice/Library/Containers', DARWIN)).toBeNull();
  });
});

describe('matchAppDataLocation — win32', () => {
  it('matches backslash paths against the catalog and returns a forward-slash root', () => {
    const match = matchAppDataLocation('C:\\Users\\Bob\\Documents\\WeChat Files\\wxid_1\\FileStorage\\File', WIN32);
    expect(match).not.toBeNull();
    expect(match?.root).toBe('C:/Users/Bob/Documents/WeChat Files');
    expect(match?.label['zh-Hans']).toBe('微信');
  });

  it('folds case for comparison', () => {
    const match = matchAppDataLocation('c:\\users\\bob\\documents\\tencent files\\123\\nt_qq data', { platform: 'win32', home: 'c:\\users\\bob' });
    expect(match?.root).toBe('c:/users/bob/Documents/Tencent Files');
    expect(match?.label['zh-Hans']).toBe('QQ');
  });

  it('matches browser profile and credential locations', () => {
    expect(matchAppDataLocation('C:\\Users\\Bob\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Cookies', WIN32)?.root).toBe(
      'C:/Users/Bob/AppData/Local/Google/Chrome/User Data',
    );
    expect(matchAppDataLocation('C:\\Users\\Bob\\AppData\\Roaming\\Thunderbird\\Profiles\\abc.default', WIN32)?.root).toBe(
      'C:/Users/Bob/AppData/Roaming/Thunderbird',
    );
    expect(matchAppDataLocation('C:\\Users\\Bob\\AppData\\Local\\Microsoft\\Vault\\V4', WIN32)?.root).toBe(
      'C:/Users/Bob/AppData/Local/Microsoft/Vault',
    );
  });

  it('does not match unrelated windows paths', () => {
    expect(matchAppDataLocation('C:\\Users\\Bob\\Documents\\Projects\\demo\\a.txt', WIN32)).toBeNull();
    expect(matchAppDataLocation('D:\\Data\\WeChat Files\\x', WIN32)).toBeNull();
  });
});

describe('matchAppDataLocation — linux', () => {
  it('matches browser and mail locations', () => {
    const firefox = matchAppDataLocation('/home/carol/.mozilla/firefox/abc.default/cookies.sqlite', LINUX);
    expect(firefox?.root).toBe('/home/carol/.mozilla/firefox');
    const chromium = matchAppDataLocation('/home/carol/.config/chromium/Default/Cookies', LINUX);
    expect(chromium?.root).toBe('/home/carol/.config/chromium');
    const evolution = matchAppDataLocation('/home/carol/.local/share/evolution/mail', LINUX);
    expect(evolution?.root).toBe('/home/carol/.local/share/evolution');
  });

  it('is case-sensitive on linux', () => {
    expect(matchAppDataLocation('/home/carol/.Mozilla/Firefox/x', LINUX)).toBeNull();
  });

  it('does not match unrelated linux paths', () => {
    expect(matchAppDataLocation('/home/carol/.mozilla/cache', LINUX)).toBeNull();
    expect(matchAppDataLocation('/home/carol/.config/other-app/config', LINUX)).toBeNull();
  });
});

describe('matchAppDataLocation — home realpath', () => {
  it('rewrites paths entering through the home realpath before matching', () => {
    const ctx: AppDataMatchContext = {
      platform: 'darwin',
      home: '/Users/alice',
      homeReal: '/System/Volumes/Data/Users/alice',
    };
    const match = matchAppDataLocation('/System/Volumes/Data/Users/alice/Library/Mail/V3/x', ctx);
    expect(match?.root).toBe('/Users/alice/Library/Mail');
    // A realpath that belongs to nobody in the catalog still misses.
    expect(matchAppDataLocation('/Users/alice/Desktop/x', ctx)).toBeNull();
  });
});
