import { describe, expect, it, vi } from "vitest";
import {
  buildTelegramPlainFallbackPlan,
  isTelegramEmptyContentError,
} from "./rich-plain-fallback.js";

function planFor(message: string) {
  return buildTelegramPlainFallbackPlan({
    plainText: "fallback body",
    err: new Error(message),
    context: "test",
    warn: () => {},
  });
}

describe("isTelegramEmptyContentError", () => {
  it.each([
    "Bad Request: message text is empty",
    "Bad Request: text must be non-empty",
    "Bad Request: RICH_MESSAGE_CONTENT_REQUIRED",
  ])("classifies %s as an empty-content rejection", (message) => {
    expect(isTelegramEmptyContentError(new Error(message))).toBe(true);
  });

  it("does not classify parse or structural rejections as empty content", () => {
    expect(isTelegramEmptyContentError(new Error("Bad Request: can't parse entities"))).toBe(false);
    expect(isTelegramEmptyContentError(new Error("Bad Request: RICH_MESSAGE_DEPTH_INVALID"))).toBe(
      false,
    );
  });
});

describe("buildTelegramPlainFallbackPlan", () => {
  // Live-verified Bot API 10.2 structural rejections (2026-07-15).
  it.each([
    "Bad Request: RICH_MESSAGE_BLOCKS_TOO_MANY",
    "Bad Request: RICH_MESSAGE_DEPTH_INVALID",
    "Bad Request: RICH_MESSAGE_TEXT_TOO_LONG",
    "Bad Request: RICH_MESSAGE_MEDIA_TOO_MANY",
    "Bad Request: RICH_MESSAGE_TABLE_COLS_TOO_MANY",
  ])("degrades structural rejection %s to plain text", (message) => {
    expect(planFor(message)?.chunks).toEqual(["fallback body"]);
  });

  it("reports structural rejections with the structural fallback trigger", () => {
    const warn = vi.fn();

    const plan = buildTelegramPlainFallbackPlan({
      plainText: "fallback body",
      err: new Error("Bad Request: RICH_MESSAGE_DEPTH_INVALID"),
      context: "test",
      warn,
    });

    expect(plan?.chunks).toEqual(["fallback body"]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("rich-degrade=plain-fallback:rich-structure-invalid"),
    );
  });

  it("degrades wire-shape parse rejections to plain text", () => {
    expect(
      planFor(
        'Bad Request: can\'t parse InputRichBlock: Field "custom_emoji_id" must be a valid Number',
      )?.chunks,
    ).toEqual(["fallback body"]);
  });

  it("rethrows unrelated errors", () => {
    expect(planFor("Bad Request: chat not found")).toBeUndefined();
  });
});
