import { describe, it, expect } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

// ---------------------------------------------------------------------------
// POO-479 unit 4 — the turn-copy audit (spec 3.6, the 不打扰 gate).
//
// The turn-copy keys speak to the user in one line of result, never mechanism:
// no 截断/上限/压缩/上下文/重试/分块/token wording anywhere, and the only
// button the new affordances add is the existing「重新发送」(spec 4: the
// client-wide buttons stay 继续 / 重新发送). zh-Hans and en are the plan §3
// 文案表 verbatim; the other locales are semantic alignments of the same
// sentences and are audited for the banned words only.
// ---------------------------------------------------------------------------
const LOCALES_DIR = join(import.meta.dir, "../locales");

const NEW_KEYS = [
  "chat.processing.compacting",
  "chat.processing.continuing",
  "chat.processing.verifying",
  "chat.turnStop.compactionFailed",
  // POO-569 B4: the compaction-loop breaker's stop note — the sixth
  // turn-stop marker, rendered in ChatDisplay alongside the other five.
  "chat.turnStop.compactionLoop",
  "chat.turnStop.incomplete",
  "chat.turnStop.noResponse",
  "chat.turnStop.planNoProgress",
  "chat.turnStop.stalled",
] as const;

const PLAN_TABLE_ZH: Record<(typeof NEW_KEYS)[number], string> = {
  "chat.processing.compacting": "正在整理之前的对话…",
  "chat.processing.continuing": "正在接着写…",
  // POO-481 U7/U8 (plan §10 逐字) — the plan verify phase line and the
  // two-rounds stop note (the fifth turn-stop note, now rendered in
  // ChatDisplay alongside the original four).
  "chat.processing.verifying": "正在核对是否都做到了…",
  "chat.turnStop.compactionFailed": "之前的对话没能整理完，这条消息还没发出去。",
  // POO-569 B4: the breaker note — 说明可手动 /compact 或新开会话.
  "chat.turnStop.compactionLoop": "对话在整理后很快又满了，连续多次都是这样，所以我停止了自动整理以免无限循环。可以发送 /compact 手动整理，或者新开一个会话。",
  "chat.turnStop.incomplete": "这部分没写完，先停了。你回一句，它就接着做。",
  "chat.turnStop.noResponse": "这条消息没有得到回应。",
  "chat.turnStop.planNoProgress": "连续两轮没有进展，先停了。你回一句，它就接着做。",
  "chat.turnStop.stalled": "助手长时间没有响应，先停了。你回一句，它就接着做。",
};

const PLAN_TABLE_EN: Record<(typeof NEW_KEYS)[number], string> = {
  "chat.processing.compacting": "Organizing the earlier conversation…",
  "chat.processing.continuing": "Continuing where it left off…",
  "chat.processing.verifying": "Verifying that everything was done…",
  "chat.turnStop.compactionFailed": "The earlier conversation couldn't be tidied up, so this message hasn't been sent yet.",
  "chat.turnStop.compactionLoop": "The conversation filled up again right after tidying, several times in a row, so I stopped the automatic tidy-up to avoid looping. Send /compact to tidy manually, or start a new session.",
  "chat.turnStop.incomplete": "This part isn't finished, so I stopped here. Reply with anything and it will pick up where it left off.",
  "chat.turnStop.noResponse": "This message didn't get a response.",
  "chat.turnStop.planNoProgress": "Two rounds in a row made no progress, so I stopped here. Reply with anything and it will pick up where it left off.",
  "chat.turnStop.stalled": "The assistant stopped responding for a long time, so I stopped here. Reply with anything and it will pick up where it left off.",
};

/** Spec 3.6 rule 3: 说结果不说机制 — these words never appear in Polo copy. */
const BANNED_WORDS = [
  // zh (the original audit's list; 上限/截断 doubles as the ja kanji form)
  "截断", "上限", "压缩", "上下文", "重试", "分块",
  // en mechanism vocabulary (review P3: the audit covered zh only)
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

describe("POO-479 turn-copy audit (spec 3.6)", () => {
  it("every locale carries the turn-copy keys (parity is the lint; non-emptiness is the audit)", () => {
    for (const lang of LOCALES) {
      const messages = locale(lang);
      for (const key of NEW_KEYS) {
        expect(messages[key]).toBeTruthy();
      }
    }
  });

  it("zh-Hans and en are the plan §3 文案表 verbatim (locked copy)", () => {
    const zh = locale("zh-Hans");
    const en = locale("en");
    for (const key of NEW_KEYS) {
      expect(zh[key]).toBe(PLAN_TABLE_ZH[key]);
      expect(en[key]).toBe(PLAN_TABLE_EN[key]);
    }
  });

  it(`none of the zh turn-copy strings contains a mechanism word (${BANNED_WORDS.slice(0, 6).join("/")}/token)`, () => {
    const zh = locale("zh-Hans");
    for (const key of NEW_KEYS) {
      for (const banned of BANNED_WORDS) {
        expect(`${key}: ${zh[key]}`).not.toContain(banned);
      }
    }
  });

  it("none of the turn-copy strings in ANY locale carries a mechanism word", () => {
    for (const lang of LOCALES) {
      const messages = locale(lang);
      for (const key of NEW_KEYS) {
        for (const banned of BANNED_WORDS) {
          expect(`${lang}/${key}: ${messages[key]}`).not.toContain(banned);
        }
      }
    }
  });

  it("the resend affordance keeps the single existing「重新发送」label — no new button copy", () => {
    const zh = locale("zh-Hans");
    expect(zh["chat.resendLastMessage"]).toBe("重新发送");
    // The renderer's turn-stop branches reference ONLY the audited keys plus
    // the existing resend label — no new button vocabulary was invented.
    const chatDisplay = readFileSync(
      join(import.meta.dir, "../../../../../apps/electron/src/renderer/components/app-shell/ChatDisplay.tsx"),
      "utf-8",
    );
    for (const key of [...NEW_KEYS, "chat.resendLastMessage"]) {
      // String concatenation, not a template literal: the i18n coverage lint
      // scans raw source for translation-call literals — even inside comments
      // — and any templated needle would be read as the key it interpolates.
      expect(chatDisplay).toContain("t('" + key + "')");
    }
    // No other chat.turnStop.* / chat.processing.* key appears in the new
    // branches than the audited set.
    const referenced = Array.from(chatDisplay.matchAll(/t\('(chat\.(?:turnStop|processing)\.[A-Za-z]+)'\)/g)).map(m => m[1]!);
    const unexpected = referenced.filter(key => !NEW_KEYS.includes(key as (typeof NEW_KEYS)[number]) && key !== "chat.processing.thinkingElapsed");
    expect(unexpected).toEqual([]);
  });
});
