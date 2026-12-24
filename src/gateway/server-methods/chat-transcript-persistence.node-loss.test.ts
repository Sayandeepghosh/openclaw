import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, it, expect, vi } from "vitest";
import { makeTextToolResult } from "../../../test/helpers/text-tool-result.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import {
  appendTranscriptMessageSync,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { runWithSessionTranscriptReadFence } from "../../config/sessions/session-transcript-read-fence.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import {
  captureAbortedPartial,
  persistAbortedPartials,
} from "./chat-transcript-persistence.runtime.js";

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-node-loss-transcript-");

it.each(["", "Partial reply"])(
  "saves outcome-unknown results for each unfinished tool with partial text %j",
  async (text) => {
    const sessionId = "node-loss-session";
    const storePath = path.join(sessionDirs.make(), "sessions.json");
    const scope = { agentId: "main", sessionKey: "main", sessionId, storePath };
    const runId = "node-lost-run";
    const entry = { sessionId, updatedAt: 1, activeWriterRunId: runId };
    await replaceSessionEntry(scope, entry);
    const append = (idempotencyKey: string, message: object) => {
      const result = appendTranscriptMessageSync(scope, {
        idempotencyLookup: "caller-checked",
        message: { ...message, idempotencyKey },
        now: 1,
      });
      return expectDefined(result.ok ? result.value?.anchor : undefined, "committed anchor");
    };
    const originalInput = append("input", { role: "user", content: "run", timestamp: 0 });
    append(
      "tool-request",
      makeAgentAssistantMessage({
        stopReason: "toolUse",
        content: ["done", "lost-a", "lost-b"].map((id) => ({
          type: "toolCall",
          id,
          name: "exec",
          arguments: { command: id },
        })),
      }),
    );
    append("done-result", makeTextToolResult("done", "exec", "Completed", false, 1));
    const snapshot = captureAbortedPartial({
      session: {
        ok: true,
        value: { cfg: {}, storePath, canonicalKey: "main", agentId: "main", entry },
      },
      sessionKey: "main",
      sessionId,
      runId,
      text,
      abortOrigin: "placement-abandon",
    });
    const missingToolResultText =
      "The node disconnected; outcome unknown. Verify state before retrying.";
    const persist = () =>
      runWithSessionTranscriptReadFence(
        { ...originalInput, logicalTurnId: runId, role: "user" },
        () =>
          persistAbortedPartials({
            context: { logGateway: { warn: () => {} } },
            snapshots: [snapshot],
            missingToolResultText,
          }),
      );
    await persist();
    await persist();
    const messages = (await loadTranscriptEvents(scope)).flatMap((line) =>
      isRecord(line) && line.type === "message" && isRecord(line.message) ? [line.message] : [],
    );
    const results = messages.filter((message) => message.role === "toolResult");
    expect(results).toMatchObject([
      { toolCallId: "done", isError: false },
      { toolCallId: "lost-a", isError: true, content: [{ text: missingToolResultText }] },
      { toolCallId: "lost-b", isError: true, content: [{ text: missingToolResultText }] },
    ]);
    expect(
      messages.filter(
        (message) => message.role === "assistant" && JSON.stringify(message).includes('"text":'),
      ),
    ).toHaveLength(text ? 1 : 0);
  },
);

it.each([{ keepsRequest: true }, { keepsRequest: false }])(
  "finds a missing tool result after a compaction inside the turn (request kept: $keepsRequest)",
  async ({ keepsRequest }) => {
    const sessionId = "compacted-turn";
    const storePath = path.join(sessionDirs.make(), "sessions.json");
    const scope = { agentId: "main", sessionKey: "main", sessionId, storePath };
    const runId = "compacted-run";
    const entry = { sessionId, updatedAt: 1, activeWriterRunId: runId };
    await replaceSessionEntry(scope, entry);
    const source = await SessionManager.openAsync(scope);
    for (let index = 0; index < 20; index += 1) {
      await source.appendMessageAsync({ role: "user", content: `old ${index}`, timestamp: 1 });
    }
    const request = await source.appendMessageAsync({ role: "user", content: "run", timestamp: 2 });
    const call = await source.appendMessageAsync(
      makeAgentAssistantMessage({
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "lost", name: "exec", arguments: {} }],
      }),
    );
    const kept = expectDefined(keepsRequest ? request : call, "kept entry");
    await source.appendCompactionAsync("Earlier work", kept, 1_000);
    const open = vi.spyOn(SessionManager, "openAsync");
    try {
      const persist = () =>
        persistAbortedPartials({
          context: { logGateway: { warn: () => {} } },
          snapshots: [
            captureAbortedPartial({
              session: {
                ok: true,
                value: { cfg: {}, storePath, canonicalKey: "main", agentId: "main", entry },
              },
              sessionKey: "main",
              sessionId,
              runId,
              text: "",
              abortOrigin: "placement-abandon",
            }),
          ],
          missingToolResultText: "Outcome unknown.",
        });
      await persist();
      await persist();
      expect(open.mock.calls.every((args) => args[2] !== undefined)).toBe(true);
    } finally {
      open.mockRestore();
    }
    const results = (await SessionManager.openAsync(scope))
      .buildSessionContext()
      .messages.filter((message) => message.role === "toolResult");
    expect(results).toMatchObject([
      { toolCallId: "lost", isError: true, content: [{ text: "Outcome unknown." }] },
    ]);
  },
);
