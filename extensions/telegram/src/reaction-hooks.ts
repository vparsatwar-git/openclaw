// Telegram plugin module emits the channel-neutral inbound reaction hook.

import { fireAndForgetHook } from "openclaw/plugin-sdk/hook-runtime";
import { getGlobalHookRunner } from "openclaw/plugin-sdk/plugin-runtime";
import type { PluginHookHandlerMap } from "openclaw/plugin-sdk/types";

export type EmitTelegramReactionReceivedHookParams = {
  event: Parameters<PluginHookHandlerMap["reaction_received"]>[0];
  ctx: Parameters<PluginHookHandlerMap["reaction_received"]>[1];
};

export function emitTelegramReactionReceivedHook(
  params: EmitTelegramReactionReceivedHookParams,
): void {
  const hookRunner = getGlobalHookRunner();
  if (!hookRunner?.hasHooks("reaction_received")) {
    return;
  }
  fireAndForgetHook(
    Promise.resolve(hookRunner.runReactionReceived(params.event, params.ctx)),
    "telegram: reaction_received plugin hook failed",
  );
}
