// Telegram plugin module tests the reaction_received plugin-hook emitter.

import { beforeEach, describe, expect, it, vi } from "vitest";

const hookMocks = vi.hoisted(() => ({
  fireAndForgetHook: vi.fn((task: Promise<unknown>) => {
    void task;
  }),
  hasHooks: vi.fn(() => true),
  runReactionReceived: vi.fn(async () => undefined),
}));

vi.mock("openclaw/plugin-sdk/hook-runtime", () => ({
  fireAndForgetHook: hookMocks.fireAndForgetHook,
}));

vi.mock("openclaw/plugin-sdk/plugin-runtime", () => ({
  getGlobalHookRunner: () => ({
    hasHooks: hookMocks.hasHooks,
    runReactionReceived: hookMocks.runReactionReceived,
  }),
}));

const { emitTelegramReactionReceivedHook } = await import("./reaction-hooks.js");

describe("emitTelegramReactionReceivedHook", () => {
  beforeEach(() => {
    hookMocks.fireAndForgetHook.mockClear();
    hookMocks.hasHooks.mockClear();
    hookMocks.hasHooks.mockReturnValue(true);
    hookMocks.runReactionReceived.mockClear();
  });

  it("dispatches the exact minimal event and route context", () => {
    const params = {
      event: {
        messageId: "42",
        threadId: 99,
        action: "added" as const,
        emoji: "🔥",
        actorId: "9",
      },
      ctx: {
        channelId: "telegram",
        accountId: "default",
        conversationId: "-100123",
        sessionKey: "agent:main:telegram:group:-100123:topic:99",
      },
    };

    emitTelegramReactionReceivedHook(params);

    expect(hookMocks.hasHooks).toHaveBeenCalledWith("reaction_received");
    expect(hookMocks.runReactionReceived).toHaveBeenCalledWith(params.event, params.ctx);
    expect(hookMocks.fireAndForgetHook).toHaveBeenCalledWith(
      expect.any(Promise),
      "telegram: reaction_received plugin hook failed",
    );
  });

  it("does nothing when no reaction hook is registered", () => {
    hookMocks.hasHooks.mockReturnValue(false);

    emitTelegramReactionReceivedHook({
      event: { messageId: "42", action: "removed", emoji: "👍" },
      ctx: {
        channelId: "telegram",
        conversationId: "-100123",
        sessionKey: "agent:main:telegram:group:-100123",
      },
    });

    expect(hookMocks.runReactionReceived).not.toHaveBeenCalled();
    expect(hookMocks.fireAndForgetHook).not.toHaveBeenCalled();
  });
});
