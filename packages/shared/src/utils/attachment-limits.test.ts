/**
 * POO-552 (U0) — pin the platform attachment limit table.
 *
 * Values come from Plan 附录 A (lark verified against the Feishu docs on
 * 2026-12-26). This table is the single pre-check source for all media
 * waves, so every value is pinned exactly — a limit change must be a
 * deliberate table+test edit, never an accident.
 */
import { describe, expect, it } from "bun:test";
import {
  PLATFORM_ATTACHMENT_LIMITS,
  getPlatformAttachmentLimits,
} from "./attachment-limits.ts";

const MB = 1024 * 1024;

describe("PLATFORM_ATTACHMENT_LIMITS", () => {
  it("pins the lark limits verified against open.feishu.cn docs (image 10MB, file 30MB)", () => {
    expect(PLATFORM_ATTACHMENT_LIMITS.lark).toEqual({
      inboundImageBytes: 10 * MB,
      inboundFileBytes: 30 * MB,
      outboundImageBytes: 10 * MB,
      outboundFileBytes: 30 * MB,
    });
  });

  it("pins telegram inbound at the adapter cap (20MB) and outbound as no-pre-check", () => {
    expect(PLATFORM_ATTACHMENT_LIMITS.telegram).toEqual({
      inboundImageBytes: 20 * MB,
      inboundFileBytes: 20 * MB,
      outboundImageBytes: null,
      outboundFileBytes: null,
    });
  });

  it("pins whatsapp inbound at 20MB and outbound as no-pre-check", () => {
    expect(PLATFORM_ATTACHMENT_LIMITS.whatsapp).toEqual({
      inboundImageBytes: 20 * MB,
      inboundFileBytes: 20 * MB,
      outboundImageBytes: null,
      outboundFileBytes: null,
    });
  });

  it("keeps wechat media undeclared: every direction is no-pre-check", () => {
    expect(PLATFORM_ATTACHMENT_LIMITS.wechat).toEqual({
      inboundImageBytes: null,
      inboundFileBytes: null,
      outboundImageBytes: null,
      outboundFileBytes: null,
    });
  });

  it("exposes exactly the four known platforms", () => {
    expect(Object.keys(PLATFORM_ATTACHMENT_LIMITS).sort()).toEqual([
      "lark",
      "telegram",
      "wechat",
      "whatsapp",
    ]);
  });

  it("gives every platform the full four-field structure with number-or-null values", () => {
    for (const limits of Object.values(PLATFORM_ATTACHMENT_LIMITS)) {
      expect(Object.keys(limits).sort()).toEqual([
        "inboundFileBytes",
        "inboundImageBytes",
        "outboundFileBytes",
        "outboundImageBytes",
      ]);
      for (const value of Object.values(limits)) {
        expect(value === null || typeof value === "number").toBe(true);
      }
    }
  });
});

describe("getPlatformAttachmentLimits", () => {
  it("returns the table row for each known platform", () => {
    expect(getPlatformAttachmentLimits("lark")).toEqual(
      PLATFORM_ATTACHMENT_LIMITS.lark,
    );
    expect(getPlatformAttachmentLimits("telegram")).toEqual(
      PLATFORM_ATTACHMENT_LIMITS.telegram,
    );
    expect(getPlatformAttachmentLimits("whatsapp")).toEqual(
      PLATFORM_ATTACHMENT_LIMITS.whatsapp,
    );
    expect(getPlatformAttachmentLimits("wechat")).toEqual(
      PLATFORM_ATTACHMENT_LIMITS.wechat,
    );
  });

  it("returns null for unknown platforms (no guessed limits)", () => {
    expect(getPlatformAttachmentLimits("wecom")).toBeNull();
    expect(getPlatformAttachmentLimits("dingtalk")).toBeNull();
    expect(getPlatformAttachmentLimits("")).toBeNull();
    expect(getPlatformAttachmentLimits("Lark")).toBeNull();
  });
});
