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
// POO-582: the POO-562 brain-library namespaces were removed with the brain
// library UI (POO-562 had exempted only 「沉淀」/「distill」 inside them); the
// blanket gate below now covers every remaining key again.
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

const load = (file: string): Record<string, string> =>
  JSON.parse(readFileSync(join(LOCALES_DIR, file), "utf-8"));

function findBanned(
  values: Record<string, string>,
  banned: string[],
): string[] {
  const hits: string[] = [];
  for (const [key, value] of Object.entries(values)) {
    if ((LOCAL_FOLDER_KEYS as readonly string[]).includes(key)) continue;
    const low = value.toLowerCase();
    for (const term of banned) {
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
});
