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

function bigToolResultEntry(id: string, parentId: string, text: string) {
  return {
    type: "message" as const,
    id,
    parentId,
    timestamp: ts,
    message: {
      role: "toolResult" as const,
      toolCallId: `call-${id}`,
      toolName: "bash",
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

describe("real runtime proof: boundary makes the difference between compact and no-compact", () => {
  it("reset boundary: raw branch would compact, canonical projection skips compaction", () => {
    // A large toolResult in the kept tail makes raw-branch estimation over budget.
    const bigOutput = "x".repeat(20_000);
    const manager = SessionManager.fromEntries([
      {
        type: "session",
        version: CURRENT_SESSION_VERSION,
        id: "reset-decision-proof",
        timestamp: ts,
        cwd: "/tmp",
      },
      userEntry("kept-user", null, "kept question"),
      bigToolResultEntry("kept-tool", "kept-user", bigOutput),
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

    const RESERVE = 512;
    // Find a budget where raw would compact but canonical would not.
    const rawResult = shouldPreemptivelyCompactBeforePrompt({
      messages: rawMessages,
      prompt: "",
      contextTokenBudget: 4096,
      reserveTokens: RESERVE,
      toolResultMaxChars: 20_000,
    });
    const projectedResult = shouldPreemptivelyCompactBeforePrompt({
      messages: projectedMessages,
      prompt: "",
      contextTokenBudget: 4096,
      reserveTokens: RESERVE,
      toolResultMaxChars: 20_000,
    });

    console.log(
      `[reset-decision] raw branch: ${rawMessages.length} msgs, estimated=${rawResult.estimatedPromptTokens}, budget=4096, shouldCompact=${rawResult.shouldCompact}`,
    );
    console.log(
      `[reset-decision] canonical projection: ${projectedMessages.length} msgs, estimated=${projectedResult.estimatedPromptTokens}, budget=4096, shouldCompact=${projectedResult.shouldCompact}`,
    );

    expect(rawMessages.length).toBeGreaterThan(projectedMessages.length);
    expect(JSON.stringify(projectedMessages)).not.toContain("kept-tool");
    expect(projectedMessages.every((m) => m.role === "user" || m.role === "assistant")).toBe(true);
    expect(projectedResult.estimatedPromptTokens).toBeLessThan(rawResult.estimatedPromptTokens);
    // The decision split is the asserted outcome: raw history would compact,
    // while the canonical projection (this fix) skips the redundant compaction.
    expect(rawResult.shouldCompact).toBe(true);
    expect(projectedResult.shouldCompact).toBe(false);
  });
});
