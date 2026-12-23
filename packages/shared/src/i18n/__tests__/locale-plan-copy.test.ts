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
//
// POO-481 U7/U8: the remaining second line, the trace fold lines and the
// verifying status line join the audit; turnCard.todoAwaitingConfirmation is
// the todo row's small「等你确认」label (the only new TurnCard copy).
// ---------------------------------------------------------------------------
const LOCALES_DIR = join(import.meta.dir, "../locales");

const NEW_KEYS = [
  "chat.plan.doneLine",
  "chat.plan.resumeMessage",
  "chat.plan.trace.compact.after",
  "chat.plan.trace.compact.before",
  "chat.plan.trace.compact.during",
  "chat.plan.trace.continue.after",
  "chat.plan.trace.continue.during",
  "chat.plan.trace.nudge.after",
  "chat.plan.trace.nudge.during",
  "chat.processing.verifying",
  "chat.turnStop.planNoProgress",
  "turnCard.todoAwaitingConfirmation",
] as const;

/** The count-driven plural families — checked per variant below. */
const PLURAL_FAMILY = "chat.plan.pausedRemaining";
const U7_PLURAL_FAMILIES = [
  "chat.plan.remaining",
  "chat.plan.trace.verifyFailed",
] as const;

const PLAN_TABLE_ZH: Record<string, string> = {
  "chat.plan.doneLine": "已完成 {{total}} 步",
  [`${PLURAL_FAMILY}_one`]: "已暂停 · 还有 {{count}} 步没做",
  [`${PLURAL_FAMILY}_other`]: "已暂停 · 还有 {{count}} 步没做",
  "chat.plan.resumeMessage": "继续",
  "chat.turnStop.planNoProgress": "连续两轮没有进展，先停了。你回一句，它就接着做。",
  // POO-481 U7/U8 (plan §10 逐字):
  [`${U7_PLURAL_FAMILIES[0]}_one`]: "还剩 {{count}} 步没做",
  [`${U7_PLURAL_FAMILIES[0]}_other`]: "还剩 {{count}} 步没做",
  [`${U7_PLURAL_FAMILIES[1]}_one`]: "核对 · 有 {{count}} 步没做到，已重新打开",
  [`${U7_PLURAL_FAMILIES[1]}_other`]: "核对 · 有 {{count}} 步没做到，已重新打开",
  "chat.plan.trace.compact.after": "整理对话 · 第 {{n}} 步完成后",
  "chat.plan.trace.compact.before": "整理对话 · 第 {{n}} 步开始前",
  "chat.plan.trace.compact.during": "整理对话 · 第 {{n}} 步进行中",
  "chat.plan.trace.continue.after": "自动续写 · 第 {{n}} 步完成后",
  "chat.plan.trace.continue.during": "自动续写 · 第 {{n}} 步进行中",
  "chat.plan.trace.nudge.after": "自动继续 · 第 {{n}} 步完成后",
  "chat.plan.trace.nudge.during": "自动继续 · 第 {{n}} 步进行中",
  "chat.processing.verifying": "正在核对是否都做到了…",
  "turnCard.todoAwaitingConfirmation": "等你确认",
};

const PLAN_TABLE_EN: Record<string, string> = {
  "chat.plan.doneLine": "Completed {{total}} steps",
  [`${PLURAL_FAMILY}_one`]: "Paused · {{count}} step left",
  [`${PLURAL_FAMILY}_other`]: "Paused · {{count}} steps left",
  "chat.plan.resumeMessage": "Continue",
  "chat.turnStop.planNoProgress": "Two rounds in a row made no progress, so I stopped here. Reply with anything and it will pick up where it left off.",
  // POO-481 U7/U8 (plan §10 verbatim):
  [`${U7_PLURAL_FAMILIES[0]}_one`]: "{{count}} step left",
  [`${U7_PLURAL_FAMILIES[0]}_other`]: "{{count}} steps left",
  [`${U7_PLURAL_FAMILIES[1]}_one`]: "Checked · {{count}} step was not done and was reopened",
  [`${U7_PLURAL_FAMILIES[1]}_other`]: "Checked · {{count}} steps were not done and were reopened",
  "chat.plan.trace.compact.after": "Tidied up the conversation · after step {{n}}",
  "chat.plan.trace.compact.before": "Tidied up the conversation · before step {{n}}",
  "chat.plan.trace.compact.during": "Tidied up the conversation · during step {{n}}",
  "chat.plan.trace.continue.after": "Auto-continued · after step {{n}}",
  "chat.plan.trace.continue.during": "Auto-continued · during step {{n}}",
  "chat.plan.trace.nudge.after": "Kept going · after step {{n}}",
  "chat.plan.trace.nudge.during": "Kept going · during step {{n}}",
  "chat.processing.verifying": "Verifying that everything was done…",
  "turnCard.todoAwaitingConfirmation": "Waiting for you",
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
  it("every locale carries the plan keys, including the count-driven plural families", () => {
    for (const lang of LOCALES) {
      const messages = locale(lang);
      for (const key of NEW_KEYS) {
        expect(messages[key]).toBeTruthy();
      }
      // The Stop marker / PlanStrip badge / remaining second line / verify
      // fold copy are count-driven: each family must resolve for 1 (i18next
      // picks _one) and for N (picks _other). Polish legitimately grows
      // _few/_many — the parity lint allows the divergence; _one/_other must
      // exist everywhere.
      for (const family of [PLURAL_FAMILY, ...U7_PLURAL_FAMILIES]) {
        expect(messages[`${family}_one`]).toBeTruthy();
        expect(messages[`${family}_other`]).toBeTruthy();
      }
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
    const keys = [
      ...NEW_KEYS,
      `${PLURAL_FAMILY}_one`,
      `${PLURAL_FAMILY}_other`,
      ...U7_PLURAL_FAMILIES.flatMap(f => [`${f}_one`, `${f}_other`]),
    ];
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

  it("the U7 render surfaces reference exactly these keys (no invented vocabulary)", () => {
    // ChatDisplay: the remaining second line (interpolated), the「继续」
    // button label, the verifying status line and the trace fold keys via the
    // planTraceLine lookup tables.
    const chatDisplay = readFileSync(
      join(import.meta.dir, "../../../../../apps/electron/src/renderer/components/app-shell/ChatDisplay.tsx"),
      "utf-8",
    );
    expect(chatDisplay).toContain("t('chat.plan.remaining'");
    expect(chatDisplay).toContain("t('chat.plan.resumeMessage')");
    expect(chatDisplay).toContain("t('chat.processing.verifying')");
    for (const key of [
      "chat.plan.trace.compact.after",
      "chat.plan.trace.compact.before",
      "chat.plan.trace.compact.during",
      "chat.plan.trace.continue.after",
      "chat.plan.trace.continue.during",
      "chat.plan.trace.nudge.after",
      "chat.plan.trace.nudge.during",
      "chat.plan.trace.verifyFailed",
    ]) {
      expect(chatDisplay).toContain("'" + key + "'");
    }
    // The todo row's small label lives in the ui package.
    const turnCard = readFileSync(
      join(import.meta.dir, "../../../../../packages/ui/src/components/chat/TurnCard.tsx"),
      "utf-8",
    );
    expect(turnCard).toContain("t('turnCard.todoAwaitingConfirmation')");
  });
});
