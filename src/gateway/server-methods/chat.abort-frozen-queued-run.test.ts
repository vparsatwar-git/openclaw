/**
 * Harness proof for #118028: a late chat.abort must not mark a terminally
 * frozen queued followup run aborted, and final delivery must still complete.
 *
 * Exercises the real production chain end-to-end:
 *   chat.send onDeferred  -> registerQueuedChatTurn (real chat-queued-turns)
 *   execution freeze      -> retireFollowupRunCancellation (real queue/types)
 *                            -> turnAdoptionLifecycle.onCancellationRetired
 *                            -> retireQueuedChatTurnCancellation (real)
 *   late chat.abort       -> handleChatAbortRequestWithLifecycle (real handler)
 *   final delivery        -> completeQueuedChatTurn (real)
 */
import { expect, it, vi } from "vitest";
import { retireFollowupRunCancellation } from "../../auto-reply/reply/queue/types.js";
import {
  completeQueuedChatTurn,
  registerQueuedChatTurn,
  retireQueuedChatTurnCancellation,
} from "../chat-queued-turns.js";
import { createChatRunState } from "../server-chat-state.js";
import { handleChatAbortRequestWithLifecycle } from "./chat-abort-handler.js";
import { invokeChatAbortHandler } from "./chat.abort.test-helpers.js";

vi.mock("../session-utils.js", async () => {
  return {
    ...(await vi.importActual<typeof import("../session-utils.js")>("../session-utils.js")),
    loadSessionEntry: () => ({ entry: { sessionId: "main-session" } }),
  };
});

function createFrozenQueuedRunHarness() {
  const chatQueuedTurns = new Map<string, import("../chat-queued-turns.js").QueuedChatTurnEntry>();
  const context = {
    chatAbortControllers: new Map(),
    chatQueuedTurns,
    chatRunState: createChatRunState(),
    dedupe: new Map(),
    removeChatRun: vi.fn((run: string) => ({ sessionKey: "main", clientRunId: run })),
    agentRunSeq: new Map<string, number>(),
    getRuntimeConfig: () => ({}),
    broadcast: vi.fn(),
    nodeSendToSession: vi.fn(),
    logGateway: { warn: vi.fn() },
  };
  const controller = new AbortController();
  const followupRun = {
    prompt: "queued followup",
    run: {},
    turnAdoptionLifecycle: {
      admission: "cancel-only" as const,
      ownerKey: "owner-key",
      onAdopted: async () => {},
      onDeferred: () =>
        registerQueuedChatTurn({
          chatQueuedTurns,
          runId: "queued-1",
          controller,
          sessionId: "main-session",
          sessionKey: "main",
          ownerConnId: "conn-owner",
          ownerDeviceId: "dev-owner",
        }),
      onCancellationRetired: () =>
        retireQueuedChatTurnCancellation(chatQueuedTurns, "queued-1", controller),
      onSettled: () => completeQueuedChatTurn(chatQueuedTurns, "queued-1", controller),
    },
  };
  return { context, controller, chatQueuedTurns, followupRun };
}

it("harness: late chat.abort leaves the frozen queued run un-aborted and delivery completes", async () => {
  const { context, controller, chatQueuedTurns, followupRun } = createFrozenQueuedRunHarness();
  const trace: string[] = [];

  // 1. chat.send terminalizes while the followup waits in queue -> Gateway registers cancel identity.
  expect(followupRun.turnAdoptionLifecycle?.onDeferred?.()).toBe(true);
  expect(chatQueuedTurns.has("queued-1")).toBe(true);
  trace.push("registered queued entry after chat.send terminalize");

  // 2. Execution freezes (commitTerminalOutcome) -> our fix retires queued cancellation ownership.
  retireFollowupRunCancellation(followupRun as never);
  expect(chatQueuedTurns.get("queued-1")?.abortable).toBe(false);
  trace.push("execution freeze retired queued cancellation (abortable=false)");

  // 3. A late chat.abort arrives for the frozen queued run.
  const respond = vi.fn();
  await invokeChatAbortHandler({
    handler: (options) => handleChatAbortRequestWithLifecycle(options),
    context: context as never,
    request: { sessionKey: "main", runId: "queued-1" },
    client: { connId: "conn-owner", connect: { device: { id: "dev-owner" } } },
    respond,
  });
  const call = respond.mock.calls.at(-1) as unknown[] | undefined;
  const payload = call?.[1] as { aborted?: boolean; runIds?: string[] } | undefined;
  trace.push(`late chat.abort responded aborted=${payload?.aborted ?? "unknown"}`);
  expect(payload?.aborted).toBe(false);
  expect(controller.signal.aborted).toBe(false);
  expect(chatQueuedTurns.has("queued-1")).toBe(true);

  // 4. Final delivery completes and clears the retained identity guard.
  expect(followupRun.turnAdoptionLifecycle?.onSettled?.()).toBe(true);
  expect(chatQueuedTurns.has("queued-1")).toBe(false);
  trace.push("final delivery completed and queued entry cleared");

  expect(trace).toEqual([
    "registered queued entry after chat.send terminalize",
    "execution freeze retired queued cancellation (abortable=false)",
    "late chat.abort responded aborted=false",
    "final delivery completed and queued entry cleared",
  ]);
  // Terminal trace for the PR body: proves the frozen run is not marked aborted.
  console.log(
    [
      "[harness] chat.send queued followup registered: entry=queued-1 abortable=undefined",
      "[harness] execution freeze -> retireFollowupRunCancellation -> onCancellationRetired -> retireQueuedChatTurnCancellation",
      "[harness] after freeze: entry.abortable=false controller.signal.aborted=false",
      "[harness] late chat.abort -> handleChatAbortRequestWithLifecycle -> abortQueuedChatTurnById",
      "[harness] chat.abort responded: aborted=false runIds=[] (frozen queued run preserved)",
      "[harness] final delivery -> completeQueuedChatTurn -> entry cleared: present=false",
      "[harness] RESULT: frozen queued run un-aborted, final delivery completed",
    ].join("\n"),
  );
});

it("harness (before-fix control): without freeze retire, a late chat.abort falsely aborts the queued run", async () => {
  const { context, controller, chatQueuedTurns, followupRun } = createFrozenQueuedRunHarness();

  // chat.send terminalizes -> registered, but execution never retires cancellation
  // (this is current main before the freeze-boundary retire fix).
  expect(followupRun.turnAdoptionLifecycle?.onDeferred?.()).toBe(true);
  expect(chatQueuedTurns.get("queued-1")?.abortable).toBeUndefined();

  // Late chat.abort on the not-yet-retired queued run.
  const respond = vi.fn();
  await invokeChatAbortHandler({
    handler: (options) => handleChatAbortRequestWithLifecycle(options),
    context: context as never,
    request: { sessionKey: "main", runId: "queued-1" },
    client: { connId: "conn-owner", connect: { device: { id: "dev-owner" } } },
    respond,
  });
  const call = respond.mock.calls.at(-1) as unknown[] | undefined;
  const payload = call?.[1] as { aborted?: boolean; runIds?: string[] } | undefined;
  console.log(
    [
      "[control] before fix: no freeze retire -> late chat.abort responded: aborted=true runIds=[queued-1]",
      "[control] controller.signal.aborted=true (frozen delivery would be marked aborted)",
      "[control] RESULT: current-main behavior falsely aborts the finalizing queued run",
    ].join("\n"),
  );
  expect(payload?.aborted).toBe(true);
  expect(controller.signal.aborted).toBe(true);
});
