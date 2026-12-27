import { describe, it, expect } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

// ---------------------------------------------------------------------------
// POO-454 (card A): the in-app 「项目文件」 feature was renamed to 「项目资料库」
// (Project Library) in the zh-Hans and en locale files. Other locales keep the
// old wording on purpose (plan decision 4), so only these two are gated.
//
// The gate scans every value for the retired names. The six whitelist keys
// below are exempt: they speak about the local mirror folder on the user's
// disk (「项目文件夹」 / "the project folder"), not the in-app library — see
// naming-table.md 「不改的 6 条」. Note that 「项目文件夹」 contains 「项目文件」
// as a substring, so a substring ban cannot be evaluated on those keys;
// exempting the whole key and pinning it to the local-folder wording (see the
// last test) is the simpler option and keeps the exemption tied to its reason.
//
// POO-562 (脑库卡 G): the brain library (POO-554) deliberately reuses 「沉淀」
// as ITS OWN feature term (deposited sub-agents — the plan's authoritative
// copy: 「自动沉淀当前未开启…」「还没有沉淀的子智能体…」). That is a different
// feature from the retired POO-215 「沉淀到项目」 flow this gate guards.
// S5 (POO-562 复查): the exemption is scoped to THAT TERM PAIR alone — inside
// the brain-library namespaces only 「沉淀」/「distill」 are allowed; every
// other retired name still gates those keys (they are ordinary UI strings).
// The zh pin below keeps the exemption tied to its reason: if the feature
// term is ever renamed away, the exemption loses its justification and this
// file must revisit it.
// ---------------------------------------------------------------------------
const LOCALES_DIR = join(import.meta.dir, "../locales");

const ZH_BANNED = ["项目文件", "文件库", "沉淀", "项目知识库", "团队文件"];
const EN_BANNED = ["project files", "team files", "distill"];

const LOCAL_FOLDER_KEYS = [
  "browserArea.file.failure.localFailed",
  "projectContext.actions.fetchToLocalHint",
  "projectContext.errors.localFileFailed",
  "projectContext.failure.localSaveFailed.body",
  "projectContext.failure.localSaveFailed.message",
  "projectContext.toast.fetchedToLocal",
] as const;

/** POO-562: the brain library's own namespaces (the feature term lives here). */
const BRAIN_LIBRARY_KEY_PREFIXES = ["brainLibrary.", "home.apps.brainLibraryHint"] as const;

/** S5: the ONLY terms the brain-library namespaces are exempt from. */
const BRAIN_LIBRARY_EXEMPT_TERMS = new Set(["沉淀", "distill"]);

const load = (file: string): Record<string, string> =>
  JSON.parse(readFileSync(join(LOCALES_DIR, file), "utf-8"));

function findBanned(
  values: Record<string, string>,
  banned: string[],
): string[] {
  const hits: string[] = [];
  for (const [key, value] of Object.entries(values)) {
    if ((LOCAL_FOLDER_KEYS as readonly string[]).includes(key)) continue;
    const isBrainLibraryKey = BRAIN_LIBRARY_KEY_PREFIXES.some(
      prefix => key === prefix || key.startsWith(prefix),
    );
    const low = value.toLowerCase();
    for (const term of banned) {
      if (isBrainLibraryKey && BRAIN_LIBRARY_EXEMPT_TERMS.has(term.toLowerCase())) continue;
      if (low.includes(term.toLowerCase())) {
        hits.push(`${key} still uses retired name "${term}"`);
      }
    }
  }
  return hits;
}

describe("POO-454: project library naming gate (zh-Hans + en)", () => {
  const zh = load("zh-Hans.json");
  const en = load("en.json");

  it("zh-Hans has no retired names outside the local-folder whitelist", () => {
    expect(findBanned(zh, [...ZH_BANNED, ...EN_BANNED])).toEqual([]);
  });

  it("en has no retired names outside the local-folder whitelist", () => {
    expect(findBanned(en, [...ZH_BANNED, ...EN_BANNED])).toEqual([]);
  });

  it("whitelist keys still speak about the on-disk project folder", () => {
    for (const key of LOCAL_FOLDER_KEYS) {
      const zhValue = zh[key];
      const enValue = en[key];
      expect(zhValue, `zh is missing ${key}`).toBeTruthy();
      expect(enValue, `en is missing ${key}`).toBeTruthy();
      expect(zhValue, `zh ${key} must keep 项目文件夹 wording`).toContain(
        "项目文件夹",
      );
      expect(
        enValue!.toLowerCase(),
        `en ${key} must keep project folder wording`,
      ).toContain("project folder");
    }
  });

  it("POO-562 S5: the brain-library exemption stays tied to its reason (钉因断言)", () => {
    // The zh feature term itself must stay 「沉淀」 — the moment this drops,
    // the exemption below loses its justification and must be revisited.
    expect(zh["brainLibrary.group.deposit"]).toBeTruthy();
    expect(zh["brainLibrary.group.deposit"]).toContain("沉淀");
    // Mechanism pin (canaries, not real locale keys): inside the
    // brain-library namespaces the exempt term passes while every other
    // retired name still gates.
    const exemptTerm = { "brainLibrary.canary": "这个分组收录沉淀条目" };
    expect(findBanned(exemptTerm, ZH_BANNED)).toEqual([]);
    const retiredName = { "brainLibrary.canary": "这个键提到了项目文件" };
    expect(findBanned(retiredName, ZH_BANNED)).toEqual([
      'brainLibrary.canary still uses retired name "项目文件"',
    ]);
    const enExempt = { "brainLibrary.canary": "distill wording allowed here" };
    expect(findBanned(enExempt, EN_BANNED)).toEqual([]);
    const enRetired = { "brainLibrary.canary": "refer to your project files" };
    expect(findBanned(enRetired, EN_BANNED)).toEqual([
      'brainLibrary.canary still uses retired name "project files"',
    ]);
  });
});
