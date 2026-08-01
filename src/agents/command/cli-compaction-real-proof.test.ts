import { describe, expect, it } from "vitest";
import { shouldPreemptivelyCompactBeforePrompt } from "../embedded-agent-runner/run/preemptive-compaction.js";
import type { AgentMessage } from "../runtime/index.js";
import { CURRENT_SESSION_VERSION, SessionManager } from "../sessions/session-manager.js";

const ts = "2026-08-01T00:00:00.000Z";

function userEntry(id: string, parentId: string | null, content: string) {
  return {
    type: "message" as const,
    id,
    parentId,
    timestamp: ts,
    message: { role: "user" as const, content, timestamp: Date.parse(ts) },
  };
}

function toolResultEntry(id: string, parentId: string, toolName: string, text: string) {
  return {
    type: "message" as const,
    id,
    parentId,
    timestamp: ts,
    message: {
      role: "toolResult" as const,
      toolCallId: `call-${id}`,
      toolName,
      content: [{ type: "text" as const, text }],
      isError: false,
      timestamp: Date.parse(ts),
    },
  };
}

function assistantEntry(id: string, parentId: string, text: string) {
  return {
    type: "message" as const,
    id,
    parentId,
    timestamp: ts,
    message: {
      role: "assistant" as const,
      content: [{ type: "text" as const, text }],
      provider: "test-provider",
      model: "test-model",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.parse(ts),
    },
  };
}

function extractRawBranchMessages(manager: SessionManager): AgentMessage[] {
  return manager
    .getBranch()
    .flatMap((entry) =>
      entry.type === "message" && typeof entry.message === "object" && entry.message !== null
        ? [entry.message]
        : [],
    );
}

const BUDGET = 4096;
const RESERVE = 1024;

describe("real runtime proof: boundary filtering with real estimator", () => {
  it("compaction boundary: canonical projection excludes pre-boundary messages", () => {
    const manager = SessionManager.fromEntries([
      {
        type: "session",
        version: CURRENT_SESSION_VERSION,
        id: "compaction-proof",
        timestamp: ts,
        cwd: "/tmp",
      },
      userEntry("old", null, "old large message before compaction boundary"),
      userEntry("kept", "old", "retained tail message"),
      {
        type: "compaction",
        id: "compaction",
        parentId: "kept",
        timestamp: ts,
        summary: "compacted older context",
        firstKeptEntryId: "kept",
        tokensBefore: 900,
      },
      userEntry("new", "compaction", "new turn after compaction"),
    ]);

    const rawMessages = extractRawBranchMessages(manager);
    const projectedMessages = manager.buildSessionContext().messages;

    const rawResult = shouldPreemptivelyCompactBeforePrompt({
      messages: rawMessages,
      prompt: "",
      contextTokenBudget: BUDGET,
      reserveTokens: RESERVE,
    });
    const projectedResult = shouldPreemptivelyCompactBeforePrompt({
      messages: projectedMessages,
      prompt: "",
      contextTokenBudget: BUDGET,
      reserveTokens: RESERVE,
    });

    console.log(
      `[compaction-boundary] raw branch: ${rawMessages.length} msgs, shouldCompact=${rawResult.shouldCompact}, estimatedTokens=${rawResult.estimatedPromptTokens}`,
    );
    console.log(
      `[compaction-boundary] canonical projection: ${projectedMessages.length} msgs, shouldCompact=${projectedResult.shouldCompact}, estimatedTokens=${projectedResult.estimatedPromptTokens}`,
    );

    expect(JSON.stringify(projectedMessages)).not.toContain("old large message");
    expect(projectedMessages.some((m) => m.role === "compactionSummary")).toBe(true);
    expect(
      projectedMessages
        .filter((m) => m.role === "user")
        .map((m) => (m as { content: unknown }).content),
    ).toEqual(["retained tail message", "new turn after compaction"]);
    expect(rawResult.estimatedPromptTokens).toBeGreaterThan(0);
    expect(projectedResult.estimatedPromptTokens).toBeGreaterThan(0);
  });

  it("reset boundary: canonical projection excludes toolResult and pre-boundary messages", () => {
    const manager = SessionManager.fromEntries([
      {
        type: "session",
        version: CURRENT_SESSION_VERSION,
        id: "reset-proof",
        timestamp: ts,
        cwd: "/tmp",
      },
      userEntry("discarded", null, "discarded before reset"),
      userEntry("kept-user", "discarded", "kept question"),
      toolResultEntry(
        "kept-tool",
        "kept-user",
        "read",
        "large tool output that should be excluded",
      ),
      assistantEntry("kept-assistant", "kept-tool", "kept answer"),
      {
        type: "reset",
        id: "reset",
        parentId: "kept-assistant",
        timestamp: ts,
        reason: "new",
        firstKeptEntryId: "kept-user",
      },
      userEntry("new", "reset", "new turn after reset"),
    ]);

    const rawMessages = extractRawBranchMessages(manager);
    const projectedMessages = manager.buildSessionContext().messages;

    const rawResult = shouldPreemptivelyCompactBeforePrompt({
      messages: rawMessages,
      prompt: "",
      contextTokenBudget: BUDGET,
      reserveTokens: RESERVE,
    });
    const projectedResult = shouldPreemptivelyCompactBeforePrompt({
      messages: projectedMessages,
      prompt: "",
      contextTokenBudget: BUDGET,
      reserveTokens: RESERVE,
    });

    console.log(
      `[reset-boundary] raw branch: ${rawMessages.length} msgs, shouldCompact=${rawResult.shouldCompact}, estimatedTokens=${rawResult.estimatedPromptTokens}`,
    );
    console.log(
      `[reset-boundary] canonical projection: ${projectedMessages.length} msgs, shouldCompact=${projectedResult.shouldCompact}, estimatedTokens=${projectedResult.estimatedPromptTokens}`,
    );

    expect(projectedResult.estimatedPromptTokens).toBeLessThan(rawResult.estimatedPromptTokens);
    expect(JSON.stringify(projectedMessages)).not.toContain("discarded");
    expect(JSON.stringify(projectedMessages)).not.toContain("large tool output");
    expect(projectedMessages.some((m) => m.role === "toolResult")).toBe(false);
    expect(projectedMessages.every((m) => m.role === "user" || m.role === "assistant")).toBe(true);
  });
});
