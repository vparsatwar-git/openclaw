// Tests execution override directives passed through get-reply.
import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../../config/sessions.js";
import { parseInlineDirectives } from "./directive-handling.parse.js";
import {
  type ReplyExecOverrides,
  resolveConfigExecDefaults,
  resolveReplyExecOverrides,
} from "./get-reply-exec-overrides.js";

const AGENT_EXEC_DEFAULTS = {
  host: "node",
  security: "allowlist",
  ask: "always",
  node: "worker-alpha",
} as const satisfies ReplyExecOverrides;

function createSessionEntry(overrides?: Partial<SessionEntry>): SessionEntry {
  return {
    sessionId: "main",
    updatedAt: Date.now(),
    ...overrides,
  };
}

describe("resolveConfigExecDefaults", () => {
  it("inherits global tools.exec for new sessions without agent overrides (#112376)", () => {
    expect(
      resolveConfigExecDefaults({
        globalExec: {
          host: "gateway",
          security: "full",
          ask: "off",
        },
      }),
    ).toEqual({
      host: "gateway",
      security: "full",
      ask: "off",
      node: undefined,
    });
  });

  it("lets per-agent tools.exec override global defaults", () => {
    expect(
      resolveConfigExecDefaults({
        globalExec: {
          host: "gateway",
          security: "full",
          ask: "off",
          nodeCwd: "/global/workdir",
        },
        agentExec: {
          host: "node",
          security: "allowlist",
          ask: "on-miss",
          node: "worker-alpha",
          nodeCwd: "/agent/workdir",
        },
      }),
    ).toEqual({
      host: "node",
      security: "allowlist",
      ask: "on-miss",
      node: "worker-alpha",
      nodeCwd: "/agent/workdir",
    });
  });

  it("preserves global nodeCwd when the agent layer omits it", () => {
    expect(
      resolveConfigExecDefaults({
        globalExec: {
          host: "node",
          security: "full",
          ask: "off",
          node: "worker-alpha",
          nodeCwd: "/global/workdir",
        },
        agentExec: {
          security: "allowlist",
        },
      }),
    ).toEqual({
      host: "node",
      security: "allowlist",
      ask: "off",
      node: "worker-alpha",
      nodeCwd: "/global/workdir",
    });
  });

  it("derives security/ask from tools.exec.mode so reply overrides can clear a stricter mode", () => {
    expect(
      resolveConfigExecDefaults({
        globalExec: {
          host: "gateway",
          mode: "full",
        },
      }),
    ).toEqual({
      host: "gateway",
      security: "full",
      ask: "off",
      node: undefined,
    });
  });

  it("prefers explicit security/ask over mode on the same tools.exec layer (#112376)", () => {
    expect(
      resolveConfigExecDefaults({
        globalExec: {
          host: "gateway",
          mode: "deny",
          security: "full",
          ask: "off",
        },
      }),
    ).toEqual({
      host: "gateway",
      security: "full",
      ask: "off",
      node: undefined,
    });
  });

  it("returns undefined when neither global nor agent exec policy is configured", () => {
    expect(resolveConfigExecDefaults({})).toBeUndefined();
  });
});

describe("reply exec overrides", () => {
  it("uses per-agent exec defaults when session and message are unset", () => {
    expect(
      resolveReplyExecOverrides({
        directives: parseInlineDirectives("run a command"),
        sessionEntry: createSessionEntry(),
        agentExecDefaults: AGENT_EXEC_DEFAULTS,
      }),
    ).toEqual(AGENT_EXEC_DEFAULTS);
  });

  it("surfaces global tools.exec through reply overrides when the session has no exec fields (#112376)", () => {
    expect(
      resolveReplyExecOverrides({
        directives: parseInlineDirectives("run a command"),
        sessionEntry: createSessionEntry(),
        agentExecDefaults: resolveConfigExecDefaults({
          globalExec: {
            host: "gateway",
            security: "full",
            ask: "off",
          },
        }),
      }),
    ).toEqual({
      host: "gateway",
      security: "full",
      ask: "off",
      node: undefined,
    });
  });

  it("inherits configured nodeCwd for a fresh session matching the default node", () => {
    expect(
      resolveReplyExecOverrides({
        directives: parseInlineDirectives("run a command"),
        sessionEntry: createSessionEntry(),
        agentExecDefaults: resolveConfigExecDefaults({
          globalExec: {
            host: "node",
            security: "full",
            ask: "off",
            node: "worker-alpha",
            nodeCwd: "/Users/peter/Projects/openclaw",
          },
        }),
      }),
    ).toEqual({
      host: "node",
      security: "full",
      ask: "off",
      node: "worker-alpha",
      nodeCwd: "/Users/peter/Projects/openclaw",
    });
  });

  it("prefers inline exec directives, then persisted session overrides, then agent defaults", () => {
    const sessionEntry = createSessionEntry({
      execHost: "gateway",
      execSecurity: "deny",
    });

    expect(
      resolveReplyExecOverrides({
        directives: parseInlineDirectives("/exec host=auto security=full"),
        sessionEntry,
        agentExecDefaults: AGENT_EXEC_DEFAULTS,
      }),
    ).toEqual({
      ...AGENT_EXEC_DEFAULTS,
      host: "auto",
      security: "full",
    });

    expect(
      resolveReplyExecOverrides({
        directives: parseInlineDirectives("run a command"),
        sessionEntry,
        agentExecDefaults: AGENT_EXEC_DEFAULTS,
      }),
    ).toEqual({
      ...AGENT_EXEC_DEFAULTS,
      host: "gateway",
      security: "deny",
    });
  });

  it("uses persisted session exec fields for later turns", () => {
    const sessionEntry = createSessionEntry({
      execHost: "gateway",
      execSecurity: "full",
      execAsk: "always",
    });

    expect(
      resolveReplyExecOverrides({
        directives: parseInlineDirectives("run a command"),
        sessionEntry,
        agentExecDefaults: AGENT_EXEC_DEFAULTS,
      }),
    ).toEqual({
      ...AGENT_EXEC_DEFAULTS,
      host: "gateway",
      security: "full",
      ask: "always",
    });
  });

  it("carries the node cwd separately from the Gateway workspace", () => {
    expect(
      resolveReplyExecOverrides({
        directives: parseInlineDirectives("run a command"),
        sessionEntry: createSessionEntry({
          execHost: "node",
          execNode: "macbook",
          execCwd: "/Users/peter/Projects/openclaw",
        }),
      }),
    ).toEqual({
      host: "node",
      security: undefined,
      ask: undefined,
      node: "macbook",
      nodeCwd: "/Users/peter/Projects/openclaw",
    });
  });

  it("does not carry a stored cwd across an inline node override", () => {
    expect(
      resolveReplyExecOverrides({
        directives: parseInlineDirectives("/exec node=other-node"),
        sessionEntry: createSessionEntry({
          execHost: "node",
          execNode: "macbook",
          execCwd: "/Users/peter/Projects/openclaw",
        }),
        agentExecDefaults: {
          host: "node",
          node: "macbook",
          nodeCwd: "/Users/peter/Projects/openclaw",
        },
      }),
    ).toEqual({
      host: "node",
      security: undefined,
      ask: undefined,
      node: "other-node",
    });
  });
});
