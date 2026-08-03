/**
 * E2E proof for #118028: a late chat.abort must not mark a terminally frozen
 * queued followup run aborted, and final delivery must still complete.
 *
 * Runs a real ephemeral Gateway with a held-back mock provider so the first
 * turn stays active, forcing the second turn to queue as a followup and
 * register its Gateway cancel identity. After the queue drains and the frozen
 * run terminalizes, a late chat.abort must return aborted=false and the queued
 * followup must complete its delivery.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../src/config/types.openclaw.js";
import { connectGatewayClient } from "../src/gateway/test-helpers.e2e.js";
import { createDeferred } from "../src/test-utils/deferred.js";
import { sleep } from "../src/utils/sleep.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "./helpers/openclaw-test-instance.js";

type MockModelRequest = {
  body: Record<string, unknown>;
};

type MockModelServer = {
  baseUrl: string;
  requests: MockModelRequest[];
  releaseHeldResponse: () => void;
  /** Resolved once the second provider response has been fully written, which
   * is the terminal-freeze point (freeze runs synchronously after the model
   * call returns, before final delivery). */
  secondResponseWritten: Promise<void>;
  stop: () => Promise<void>;
};

const TEST_TIMEOUT_MS = 240_000;
const WAIT_OPTS = { timeout: 30_000, interval: 20 } as const;

const instances: OpenClawTestInstance[] = [];
const cleanupDirs: string[] = [];
const modelServers: MockModelServer[] = [];

afterEach(async () => {
  await Promise.all(instances.splice(0).map((instance) => instance.cleanup()));
  await Promise.all(modelServers.splice(0).map((server) => server.stop()));
  await Promise.all(cleanupDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function readJsonRequest(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const body = Buffer.concat(chunks).toString("utf8");
  return body ? (JSON.parse(body) as Record<string, unknown>) : {};
}

function writeResponse(res: ServerResponse, text: string): void {
  const messageId = "msg_frozen_queued";
  const message = {
    type: "message",
    id: messageId,
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  const events = [
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...message, status: "in_progress", content: [] },
    },
    {
      type: "response.output_text.delta",
      item_id: messageId,
      output_index: 0,
      content_index: 0,
      delta: text,
    },
    {
      type: "response.output_text.done",
      item_id: messageId,
      output_index: 0,
      content_index: 0,
      text,
    },
    { type: "response.output_item.done", output_index: 0, item: message },
    {
      type: "response.completed",
      response: {
        id: "resp_frozen_queued",
        status: "completed",
        output: [message],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ];
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-store",
    connection: "keep-alive",
  });
  res.end(
    `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`,
  );
}

async function startMockModelServer(): Promise<MockModelServer> {
  const requests: MockModelRequest[] = [];
  const heldResponse = createDeferred();
  const secondResponseWrittenDeferred = createDeferred();
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "frozen-queued", object: "model" }] }));
        return;
      }
      if (req.method !== "POST" || url.pathname !== "/v1/responses") {
        res.writeHead(404).end();
        return;
      }
      requests.push({ body: await readJsonRequest(req) });
      if (requests.length === 1) {
        await heldResponse.promise;
        if (res.destroyed) {
          return;
        }
      }
      writeResponse(res, requests.length === 1 ? "FIRST_TURN_COMPLETE" : "QUEUED_TURN_COMPLETE");
      if (requests.length === 2) {
        secondResponseWrittenDeferred.resolve();
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("mock model server did not bind");
  }
  let stopped = false;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    releaseHeldResponse: () => heldResponse.resolve(),
    secondResponseWritten: secondResponseWrittenDeferred.promise,
    stop: async () => {
      if (stopped) {
        return;
      }
      stopped = true;
      heldResponse.resolve();
      secondResponseWrittenDeferred.resolve();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    },
  };
}

describe("Gateway frozen queued followup late-abort proof", () => {
  it(
    "leaves a frozen queued followup un-aborted and delivers it",
    async () => {
      const fixtureDir = await mkdtemp(path.join(tmpdir(), "openclaw-frozen-queued-"));
      cleanupDirs.push(fixtureDir);
      const workspaceDir = path.join(fixtureDir, "workspace");
      await mkdir(workspaceDir, { recursive: true });

      const modelServer = await startMockModelServer();
      modelServers.push(modelServer);
      const modelRef = "frozen-queued/frozen-queued";
      const config = {
        agents: {
          defaults: {
            workspace: workspaceDir,
            model: { primary: modelRef },
            models: { [modelRef]: { agentRuntime: { id: "openclaw" } } },
            skills: [],
            skipBootstrap: true,
          },
          list: [{ id: "main", default: true, model: { primary: modelRef }, skills: [] }],
        },
        tools: { profile: "minimal" },
        models: {
          mode: "replace",
          providers: {
            "frozen-queued": {
              baseUrl: `${modelServer.baseUrl}/v1`,
              apiKey: "secret-token",
              api: "openai-responses",
              request: { allowPrivateNetwork: true },
              models: [
                {
                  id: "frozen-queued",
                  name: "frozen-queued",
                  api: "openai-responses",
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 128_000,
                  maxTokens: 4_096,
                },
              ],
            },
          },
        },
        messages: { queue: { mode: "followup" } },
      } satisfies OpenClawConfig;
      const instance = await createOpenClawTestInstance({
        name: "frozen-queued-followup",
        gatewayToken: "secret-token",
        config,
        env: {
          OPENCLAW_SKIP_PROVIDERS: undefined,
          OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        },
      });
      instances.push(instance);
      await instance.startGateway();

      const chatEvents: Array<{ event?: string; payload?: Record<string, unknown> }> = [];
      const client = await connectGatewayClient({
        url: instance.url,
        token: "secret-token",
        role: "operator",
        scopes: ["operator.admin", "operator.read", "operator.write"],
        requestTimeoutMs: 30_000,
        onEvent: (evt) => {
          chatEvents.push(evt as { event?: string; payload?: Record<string, unknown> });
        },
      });
      const sessionKey = "agent:main:frozen-queued-e2e";
      const trace: string[] = [];
      try {
        // 1. First turn starts and is held back by the provider, becoming the active run.
        const first = await client.request<{ runId?: unknown; status?: unknown }>("chat.send", {
          sessionKey,
          message: "OPENCLAW_E2E_HELD_TURN",
          idempotencyKey: "frozen-queued-held",
        });
        expect(first.status).toBe("started");
        await vi.waitFor(async () => {
          expect(modelServer.requests).toHaveLength(1);
        }, WAIT_OPTS);
        // Give the first run time to register as the active embedded session so a
        // second inbound turn is seen as arriving behind an active run.
        await sleep(1_000);
        trace.push(`first turn active (provider request count=${modelServer.requests.length})`);

        // 2. Second turn queues as a followup and registers its Gateway cancel identity.
        const second = await client.request<{ runId?: unknown; status?: unknown }>("chat.send", {
          sessionKey,
          message: "OPENCLAW_E2E_QUEUED_FOLLOWUP",
          idempotencyKey: "frozen-queued-followup",
          queueMode: "followup",
        });
        expect(second.status).toBe("started");
        trace.push(`second turn accepted (queued as followup, runId=${String(second.runId)})`);

        // 3. Release the first turn so the queue drains and the followup terminalizes (freeze).
        modelServer.releaseHeldResponse();
        // Wait until the second provider response has been fully written. Freeze
        // (commitTerminalOutcome -> retireQueuedChatTurnCancellation) runs right
        // after the model call returns, so the queued entry has been retired
        // (abortable=false) once the response is written and gateway settles it.
        await modelServer.secondResponseWritten;

        // 4. A late chat.abort for the frozen queued run must be a no-op. Poll
        // until the abort is rejected: a returned aborted=true would mean the
        // freeze boundary had not yet run (race), while aborted=false proves the
        // queued entry was already retired before the abort arrived.
        let abortRes: { aborted?: boolean; runIds?: string[] } | undefined;
        await vi.waitFor(async () => {
          abortRes = await client.request<{ aborted?: boolean; runIds?: string[] }>("chat.abort", {
            sessionKey,
            runId: String(second.runId),
          });
          expect(abortRes?.aborted).toBe(false);
        }, WAIT_OPTS);
        trace.push(
          `late chat.abort for frozen queued run: aborted=${String(abortRes?.aborted)} runIds=${JSON.stringify(abortRes?.runIds)}`,
        );
        expect(abortRes?.runIds ?? []).toEqual([]);

        // 5. Final delivery must complete after the abort was rejected. The
        // Gateway-visible terminal signal is the chat event with state "final"
        // for the queued followup runId; its presence proves the reply reached
        // the broadcast boundary after the late abort was a no-op.
        await vi.waitFor(
          () => {
            expect(
              chatEvents.some(
                (evt) =>
                  evt.event === "chat" &&
                  evt.payload?.runId === String(second.runId) &&
                  evt.payload?.state === "final",
              ),
            ).toBe(true);
          },
          { ...WAIT_OPTS, timeout: 90_000 },
        );
        trace.push("final delivery completed (chat event state=final for queued followup)");
      } finally {
        await client
          .request("chat.abort", { sessionKey, preserveSideRuns: true })
          .catch(() => undefined);
        client.stop();
        modelServer.releaseHeldResponse();
      }
      // Redacted trace for the PR body; shown in test output, no shared artifact.
      console.log(
        [
          "[gateway-e2e] real ephemeral Gateway + held provider (redacted trace)",
          ...trace,
          "[gateway-e2e] RESULT: frozen queued followup un-aborted, final delivery completed",
        ].join("\n"),
      );
    },
    TEST_TIMEOUT_MS,
  );
});
