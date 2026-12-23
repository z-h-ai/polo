import { describe, it, expect } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

// ---------------------------------------------------------------------------
// POO-481 U4 review P0-b — the plan-copy audit (locale-turn-stop-copy style).
//
// The chat.plan.* keys and chat.turnStop.planNoProgress speak in one line of
// state, never mechanism. Their rendered copy is PERSISTED verbatim in the
// session JSONL (the Stop marker, the「继续」bubble, the plan_completed row,
// the plan_no_progress note store i18n.t() output as content), so the keys
// had to land with the unit — a later locale batch would never backfill old
// conversations. zh-Hans and en are the plan §10 copy table verbatim; the
// other locales are semantic alignments of the same sentences and are
// audited for the banned words only (same list as the turn-stop audit).
// ---------------------------------------------------------------------------
const LOCALES_DIR = join(import.meta.dir, "../locales");

const NEW_KEYS = [
  "chat.plan.doneLine",
  "chat.plan.resumeMessage",
  "chat.turnStop.planNoProgress",
] as const;

/** The plural family (count-driven) — checked per variant below. */
const PLURAL_FAMILY = "chat.plan.pausedRemaining";

const PLAN_TABLE_ZH: Record<string, string> = {
  "chat.plan.doneLine": "已完成 {{total}} 步",
  [`${PLURAL_FAMILY}_one`]: "已暂停 · 还有 {{count}} 步没做",
  [`${PLURAL_FAMILY}_other`]: "已暂停 · 还有 {{count}} 步没做",
  "chat.plan.resumeMessage": "继续",
  "chat.turnStop.planNoProgress": "连续两轮没有进展，先停了。你回一句，它就接着做。",
};

const PLAN_TABLE_EN: Record<string, string> = {
  "chat.plan.doneLine": "Completed {{total}} steps",
  [`${PLURAL_FAMILY}_one`]: "Paused · {{count}} step left",
  [`${PLURAL_FAMILY}_other`]: "Paused · {{count}} steps left",
  "chat.plan.resumeMessage": "Continue",
  "chat.turnStop.planNoProgress": "Two rounds in a row made no progress, so I stopped here. Reply with anything and it will pick up where it left off.",
};

/** Spec 3.6 rule 3: 说结果不说机制 — these words never appear in Polo copy. */
const BANNED_WORDS = [
  // zh (the turn-stop audit's list; 上限/截断 doubles as the ja kanji form)
  "截断", "上限", "压缩", "上下文", "重试", "分块",
  // en mechanism vocabulary
  "retry", "Retry", "RETRY",
  "context", "Context",
  "token", "Token", "TOKEN",
  "truncate", "Truncate", "TRUNCATE",
  "chunk", "Chunk", "CHUNK",
  // ja mechanism vocabulary
  "再試行", "リトライ", "トークン", "切り詰め", "圧縮", "文脈", "分割", "チャンク",
];

function locale(lang: string): Record<string, string> {
  return JSON.parse(readFileSync(join(LOCALES_DIR, `${lang}.json`), "utf-8")) as Record<string, string>;
}

const LOCALES = ["zh-Hans", "en", "de", "es", "hu", "ja", "pl"];

describe("POO-481 plan-copy audit (locale-turn-stop-copy style)", () => {
  it("every locale carries the plan keys, including the pausedRemaining plural family", () => {
    for (const lang of LOCALES) {
      const messages = locale(lang);
      for (const key of NEW_KEYS) {
        expect(messages[key]).toBeTruthy();
      }
      // The Stop marker / PlanStrip badge copy is count-driven: the family
      // must resolve for 1 (i18next picks _one) and for N (picks _other).
      // Polish legitimately grows _few/_many — the parity lint allows the
      // divergence; _one/_other must exist everywhere.
      expect(messages[`${PLURAL_FAMILY}_one`]).toBeTruthy();
      expect(messages[`${PLURAL_FAMILY}_other`]).toBeTruthy();
    }
  });

  it("zh-Hans and en are the plan §10 文案表 verbatim (locked copy)", () => {
    const zh = locale("zh-Hans");
    const en = locale("en");
    for (const [key, copy] of Object.entries(PLAN_TABLE_ZH)) {
      expect(zh[key]).toBe(copy);
    }
    for (const [key, copy] of Object.entries(PLAN_TABLE_EN)) {
      expect(en[key]).toBe(copy);
    }
  });

  it("none of the zh plan strings contains a mechanism word", () => {
    const zh = locale("zh-Hans");
    for (const key of Object.keys(PLAN_TABLE_ZH)) {
      for (const banned of BANNED_WORDS) {
        expect(`${key}: ${zh[key]}`).not.toContain(banned);
      }
    }
  });

  it("none of the plan strings in ANY locale carries a mechanism word", () => {
    const keys = [...NEW_KEYS, `${PLURAL_FAMILY}_one`, `${PLURAL_FAMILY}_other`];
    for (const lang of LOCALES) {
      const messages = locale(lang);
      for (const key of keys) {
        for (const banned of BANNED_WORDS) {
          expect(`${lang}/${key}: ${messages[key]}`).not.toContain(banned);
        }
      }
    }
  });

  it("the persisted-content call sites reference exactly these keys (no invented vocabulary)", () => {
    // The four main-process surfaces that persist t() output as message
    // content: the app-quit backfill marker, the Stop-button marker, the
    // planResume「继续」bubble and the plan_completed row. The coverage lint
    // pins the literal keys in en.json; THIS pins the audit set — a new
    // persisted plan copy key must join the table above, not appear silently.
    const sessionManager = readFileSync(
      join(import.meta.dir, "../../../../server-core/src/sessions/SessionManager.ts"),
      "utf-8",
    );
    expect(sessionManager).toContain("i18n.t('" + PLURAL_FAMILY + "'");
    expect(sessionManager).toContain("i18n.t('chat.plan.resumeMessage')");
    // doneLine is a pluralized interpolation key — the call site MUST pass
    // { total }, so pin the interpolated form, not the bare key.
    expect(sessionManager).toContain("i18n.t('chat.plan.doneLine', { total })");
    // chat.turnStop.planNoProgress rides pushTurnStopNote's i18nKey parameter
    // (same shape as the four audited turn-stop keys) — the call site pins it.
    expect(sessionManager).toContain("'chat.turnStop.planNoProgress'");
  });
});
