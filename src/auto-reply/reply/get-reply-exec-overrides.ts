/** Resolves effective exec-tool overrides for reply runs. */
import type { ExecToolDefaults } from "../../agents/bash-tools.js";
import type { SessionEntry } from "../../config/sessions.js";
import { applyExecPolicyLayer } from "../../infra/exec-policy.js";
import type { InlineDirectives } from "./directive-handling.parse.js";

/** Exec defaults that can be overridden by inline directives or session state. */
export type ReplyExecOverrides = Pick<
  ExecToolDefaults,
  "host" | "security" | "ask" | "node" | "nodeCwd"
>;

/** Config-layer exec fields used to seed reply overrides for new sessions. */
export type ConfigExecDefaultsInput = Pick<
  ExecToolDefaults,
  "host" | "mode" | "security" | "ask" | "node" | "nodeCwd"
>;

/**
 * Prefer explicit security/ask over mode on the same layer so reply inheritance
 * matches `/exec` (which clears mode) and CLI `tools.exec.security` display (#112376).
 */
function preferLegacyExecFields(
  layer?: ConfigExecDefaultsInput,
): ConfigExecDefaultsInput | undefined {
  if (!layer) {
    return undefined;
  }
  if (layer.security !== undefined || layer.ask !== undefined) {
    const { mode: _mode, ...rest } = layer;
    return rest;
  }
  return layer;
}

/**
 * Merge global + per-agent `tools.exec` the same way coding-tools resolution does,
 * then project host/security/ask/node/nodeCwd for reply-session overrides (#112376).
 */
export function resolveConfigExecDefaults(params: {
  globalExec?: ConfigExecDefaultsInput;
  agentExec?: ConfigExecDefaultsInput;
}): ReplyExecOverrides | undefined {
  const layeredPolicy = applyExecPolicyLayer(
    applyExecPolicyLayer({}, preferLegacyExecFields(params.globalExec)),
    preferLegacyExecFields(params.agentExec),
  );
  const host = params.agentExec?.host ?? params.globalExec?.host;
  const node = params.agentExec?.node ?? params.globalExec?.node;
  const nodeCwd = params.agentExec?.nodeCwd ?? params.globalExec?.nodeCwd;
  const security = layeredPolicy.security;
  const ask = layeredPolicy.ask;
  if (!host && !security && !ask && !node && !nodeCwd) {
    return undefined;
  }
  return {
    host,
    security,
    ask,
    node,
    ...(nodeCwd ? { nodeCwd } : {}),
  };
}

/** Resolves effective exec defaults for a reply run. */
export function resolveReplyExecOverrides(params: {
  directives: InlineDirectives;
  sessionEntry?: SessionEntry;
  agentExecDefaults?: ReplyExecOverrides;
}): ReplyExecOverrides | undefined {
  const host =
    params.directives.execHost ??
    (params.sessionEntry?.execHost as ReplyExecOverrides["host"]) ??
    params.agentExecDefaults?.host;
  const security =
    params.directives.execSecurity ??
    (params.sessionEntry?.execSecurity as ReplyExecOverrides["security"]) ??
    params.agentExecDefaults?.security;
  const ask =
    params.directives.execAsk ??
    (params.sessionEntry?.execAsk as ReplyExecOverrides["ask"]) ??
    params.agentExecDefaults?.ask;
  const node =
    params.directives.execNode ?? params.sessionEntry?.execNode ?? params.agentExecDefaults?.node;
  const sessionNodeCwd =
    node && node === params.sessionEntry?.execNode ? params.sessionEntry.execCwd : undefined;
  const defaultsNodeCwd =
    node && node === params.agentExecDefaults?.node
      ? params.agentExecDefaults.nodeCwd
      : undefined;
  const nodeCwd = sessionNodeCwd ?? defaultsNodeCwd;
  if (!host && !security && !ask && !node && !nodeCwd) {
    return undefined;
  }
  return { host, security, ask, node, ...(nodeCwd ? { nodeCwd } : {}) };
}
