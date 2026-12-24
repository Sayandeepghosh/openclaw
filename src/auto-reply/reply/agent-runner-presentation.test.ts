import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { describe, expect, it, vi } from "vitest";
import { recordEmbeddedToolReceipt } from "../../agents/embedded-agent-runner/tool-send-receipts.js";
import {
  createSubscribedSessionHarness,
  emitMessageStartAndEndForAssistantText,
} from "../../agents/embedded-agent-subscribe.e2e-harness.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { createStructuredOutboundPayloadPlan } from "../../infra/outbound/payloads.js";
import { sentMediaDigestsKey } from "../../media/sent-media-digests.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { withTempDir } from "../../test-utils/temp-dir.js";
import {
  getReplyPayloadMetadata,
  markReplyPayloadForSourceSuppressionDelivery,
  setReplyPayloadMetadata,
} from "../reply-payload.js";
import type { GetReplyOptions, ReplyPayload } from "../types.js";
import type { AgentTurnParams } from "./agent-runner-execution.types.js";
import { createAgentTurnPresentation } from "./agent-runner-presentation.js";
import { createBlockReplyPipeline } from "./block-reply-pipeline.js";
import type { DirectBlockDelivery } from "./reply-delivery.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";
import { filterMessagingToolReplyPayload } from "./reply-payloads-dedupe.js";
import { createTypingSignaler } from "./typing-mode.js";
import { createTypingController } from "./typing.js";

function createPresentation(
  options: {
    silentExpected?: boolean;
    directBlockDeliveries?: DirectBlockDelivery[];
    conversationContext?: string;
    onPartialReply?: GetReplyOptions["onPartialReply"];
    replyOperation?: AgentTurnParams["replyOperation"];
    typingSignals?: AgentTurnParams["typingSignals"];
    onBlockReply?: GetReplyOptions["onBlockReply"];
    onPreparedBlockReply?: GetReplyOptions["onPreparedBlockReply"];
    pipeline?: AgentTurnParams["blockReplyPipeline"];
    streaming?: boolean;
    workspaceDir?: string;
  } = {},
) {
  const typing = createTypingController({});
  const turn = {
    followupRun: {
      run: {
        silentExpected: options.silentExpected === true,
        workspaceDir: options.workspaceDir ?? "/tmp",
      },
    },
    sessionCtx: { agentText: options.conversationContext },
    opts: {
      onPartialReply: options.onPartialReply,
      onBlockReply: options.onBlockReply,
      onPreparedBlockReply: options.onPreparedBlockReply,
    },
    typingSignals:
      options.typingSignals ??
      createTypingSignaler({
        typing,
        mode: "never",
      }),
    replyOperation: options.replyOperation,
    blockStreamingEnabled: options.streaming ?? true,
    blockReplyPipeline: options.pipeline ?? null,
    applyReplyToMode: (payload: ReplyPayload) => payload,
  } as unknown as AgentTurnParams;
  const presentation = createAgentTurnPresentation({
    turn,
    replyMediaContext: {
      normalizePayload: async (payload) => payload,
    },
    directBlockDeliveries: options.directBlockDeliveries ?? [],
  });
  return { ...presentation, typing };
}

it.each(["direct", "buffered"] as const)(
  "applies silent-turn policy before %s delivery bookkeeping",
  async (mode) => {
    const delivered: ReplyPayload[] = [];
    const directBlockDeliveries: DirectBlockDelivery[] = [];
    const onBlockReply = (payload: ReplyPayload) => {
      delivered.push(payload);
    };
    const pipeline =
      mode === "buffered" ? createBlockReplyPipeline({ onBlockReply, timeoutMs: 0 }) : null;
    const presentation = createPresentation({
      silentExpected: true,
      directBlockDeliveries,
      onBlockReply,
      pipeline,
    });
    const { typing } = presentation;
    const blockReplyHandler = expectDefined(presentation.blockReplyHandler, "block reply handler");
    try {
      const suppressed: ReplyPayload[] = [
        { text: "Private maintenance output." },
        { mediaUrls: ["https://example.invalid/private.png"] },
        { audioAsVoice: true },
      ];
      for (const payload of suppressed) {
        await blockReplyHandler(payload);
      }
      await pipeline?.flush({ force: true });
      expect(delivered).toEqual([]);
      expect(directBlockDeliveries).toEqual([]);
      expect(pipeline?.didStream() ?? false).toBe(false);

      const permitted: ReplyPayload[] = [
        { text: "Maintenance failed.", isError: true },
        {
          text: "Spoken reply.",
          mediaUrls: ["https://example.invalid/voice.opus"],
          audioAsVoice: true,
        },
        markReplyPayloadForSourceSuppressionDelivery({
          text: "Host notice.",
          isStatusNotice: true,
        }),
      ];
      for (const payload of permitted) {
        await blockReplyHandler(payload);
        await pipeline?.flush({ force: true });
      }
      expect(delivered).toMatchObject(permitted);
    } finally {
      pipeline?.stop();
      typing.cleanup();
    }
  },
);

it("refreshes typing for whitespace appended while typing sends are failing", async () => {
  vi.useFakeTimers();
  const onCleanup = vi.fn();
  const onReplyStart = vi
    .fn<() => Promise<void>>()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValue(new Error("temporary typing send failure"));
  const typing = createTypingController({ onReplyStart, onCleanup });
  const presentation = createPresentation({
    typingSignals: createTypingSignaler({ typing, mode: "message" }),
  });
  try {
    await presentation.presentPartialReply({ text: "answer", delta: "answer" }, "embedded");
    await vi.advanceTimersByTimeAsync(119_000);
    await presentation.presentPartialReply({ text: "answer ", delta: " " }, "embedded");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(typing.isActive()).toBe(true);
    expect(onCleanup).not.toHaveBeenCalled();
  } finally {
    typing.cleanup();
    vi.useRealTimers();
  }
});

it("strips split heartbeat tokens and preserves replacement partials", async () => {
  const texts: Array<string | undefined> = [];
  const presentation = createPresentation({
    onPartialReply: (payload) => {
      texts.push(payload.text);
    },
  });
  for (const payload of [
    { text: "HEARTBEAT_", delta: "HEARTBEAT_" },
    { text: "HEARTBEAT_OK", delta: "OK" },
    { text: "HEARTBEAT_OK details", delta: " details" },
    { text: "replacement", delta: "", replace: true as const },
  ]) {
    await presentation.presentPartialReply(payload, "embedded");
  }
  expect(texts).toEqual(["HEARTBEAT_", "details", "replacement"]);
});

it.each([
  ["producer-authored silence", "NO_REPLY", true, "First.\n\nLast."],
  ["prepared literal suffix", "NO_REPLY", false, "First.\n\nNO_REPLY\n\nLast."],
  [
    "directive-stripped literal",
    "[tool calls omitted]\nNO_REPLY",
    false,
    "First.\n\nNO_REPLY\n\nLast.",
  ],
] as const)(
  "preserves %s policy through coalesced prepared delivery",
  async (_name, text, silent, expected) => {
    const delivered = vi.fn(async (_payload: ReplyPayload) => {});
    const dispatcher = createReplyDispatcher({
      deliver: delivered,
      deliverPrepared: async (plan) => delivered(plan.payload),
    });
    const forwardPrepared: NonNullable<
      NonNullable<AgentTurnParams["opts"]>["onPreparedBlockReply"]
    > = async (plan) => {
      dispatcher.sendPreparedReply("block", plan);
      await dispatcher.waitForIdle();
    };
    const pipeline = createBlockReplyPipeline({
      onBlockReply: async (payload) => {
        for (const plan of createStructuredOutboundPayloadPlan([payload])) {
          await forwardPrepared(plan);
        }
      },
      timeoutMs: 0,
      coalescing: { minChars: 1, maxChars: 1200, idleMs: 0, joiner: "\n\n" },
    });
    const presentation = createPresentation({ onPreparedBlockReply: forwardPrepared, pipeline });
    const { typing } = presentation;
    const handler = expectDefined(presentation.blockReplyHandler, "block reply handler");
    const middle = setReplyPayloadMetadata({ text }, silent ? { silentReply: true } : {});
    try {
      await handler({ text: "First." });
      await handler(middle);
      await handler({ text: "Last." });
      await pipeline.flush({ force: true });
      await dispatcher.waitForIdle();

      expect(delivered.mock.calls.map(([payload]) => payload.text)).toEqual([expected]);
    } finally {
      pipeline.stop();
      typing.cleanup();
      dispatcher.markComplete();
      await dispatcher.waitForIdle();
    }
  },
);

it.each(["active", "committed", "completed"] as const)(
  "fences delayed typing when the reply operation is %s",
  async (ending) => {
    const replyOperation = createReplyOperation({
      sessionKey: `agent:main:typing-${ending}`,
      sessionId: `typing-${ending}`,
      resetTriggered: false,
    });
    replyOperation.setPhase("running");
    const typing = createDeferredCore();
    const onPresentation = vi.fn(() => true);
    const presentation = createPresentation({ replyOperation });
    const pending = presentation.presentWithTyping(typing.promise, onPresentation);
    try {
      expect(onPresentation).not.toHaveBeenCalled();
      if (ending === "committed") {
        replyOperation.freezeAbort();
      } else if (ending === "completed") {
        replyOperation.complete();
      }
      expect(replyOperation.abortSignal.aborted).toBe(false);
      typing.resolve();
      await pending;
      expect(onPresentation).toHaveBeenCalledTimes(ending === "active" ? 1 : 0);
    } finally {
      typing.resolve();
      await pending;
      replyOperation.complete();
    }
  },
);

const marker = "[Current message - respond to this]";
const currentContext = `${marker}\nprivate inbound paragraph`;
const historyContext = `[Chat messages since your last reply - for context]\nAlice: private history\n\n${currentContext}`;
const wrap = (text: string, prefix: string, continuation = prefix) =>
  text
    .split("\n")
    .map((line, index) => `${index === 0 ? prefix : continuation}${line}`)
    .join("\n");
const repeatedContext = `${marker}\nprivate first paragraph\n${marker}\nprivate final paragraph`;
const streamedAnswer = "Visible streamed answer.";
const xmlContext = historyContext.replace(
  "private inbound paragraph",
  '<function_calls><invoke name="exec">private XML</invoke></function_calls>\nprivate inbound paragraph',
);
type PromptCase = [
  name: string,
  copied: string,
  context?: string,
  answer?: string,
  skippedLengths?: number[],
];
const promptCases: PromptCase[] = [
  ...(
    [
      ["standard", "> "],
      ["nested", "> > ", ">> "],
      ["bulleted list", "- "],
      ["numbered list", "1. "],
      ["heading", "# "],
      ["multiline list", "- ", "  "],
      ["quoted list", "> - ", ">   "],
      ["mixed code indentation", "    ", "\t"],
      ["unwrapped marker", "", "> "],
      ["very wide list", "- ", " ".repeat(320)],
      ["deep quote", "> ", `${">".repeat(320)} `],
    ] satisfies Array<[string, string, string?]>
  ).map(([name, prefix, continuation]): PromptCase => [
    name,
    wrap(historyContext, prefix, continuation),
    historyContext,
    streamedAnswer,
  ]),
  ...(
    [
      ["prompt-owned bullet", "- ", "    ", "- "],
      ["prompt-owned quote", "> ", ">> ", "> "],
    ] satisfies Array<[string, string, string, string]>
  ).map(([name, prefix, continuation, sourcePrefix]): PromptCase => {
    const context = `${marker}\n${sourcePrefix}private inbound paragraph`;
    return [name, wrap(context, prefix, continuation), context];
  }),
  ["same-line answer", wrap(currentContext, "Visible answer: ", "> ")],
  ["carriage returns", currentContext.replace(/\n/g, "\r"), currentContext, "Visible answer."],
  ["repeated source marker", wrap(repeatedContext, "- ", " ".repeat(320)), repeatedContext],
  [
    "unwrapped history",
    historyContext,
    historyContext,
    streamedAnswer,
    [1, 9, 50, 74, historyContext.length - 1],
  ],
  ...["private", "private inbound"].map((prefix): PromptCase => [
    `marker flood: ${prefix}`,
    `${marker}\n`.repeat(32) + prefix,
  ]),
  ["XML cleanup", xmlContext, xmlContext, streamedAnswer],
];
it.each(promptCases)(
  "withholds private prompt bytes: %s",
  (_name, copied, context, answer, skippedLengths) => {
    const presentation = createPresentation({ conversationContext: context ?? currentContext });
    for (let length = 1; length <= copied.length; length += 1) {
      const visibleText =
        presentation.normalizeStreamingText({ text: copied.slice(0, length) }).text ?? "";
      expect(visibleText).not.toContain("Alice");
      expect(visibleText).not.toContain("private");
    }
    for (const length of skippedLengths ?? []) {
      expect(presentation.normalizeStreamingText({ text: copied.slice(0, length) })).toEqual({
        skip: true,
      });
    }
    if (answer) {
      expect(presentation.normalizeStreamingText({ text: `${copied}\n\n${answer}` })).toEqual({
        text: answer,
        skip: false,
      });
    }
  },
);

it.each([
  ...["Safe introductory answer.\n", "Safe introductory answer: ", "```text\n"].map((prefix) => ({
    name: `safe prefix ${JSON.stringify(prefix)}`,
    text: prefix + currentContext.slice(0, 12),
    expected: prefix,
  })),
  {
    name: "newline-heavy answer",
    expected: undefined,
    text: Array.from({ length: 2_000 }, (_, index) => `Visible line ${index}`).join("\n"),
  },
  {
    name: "bracket-heavy answer",
    text: `${marker}${"[".repeat(40_000)}`,
    expected: `${marker}${"[".repeat(39_999)}`,
  },
])("preserves $name around prompt filtering", ({ text, expected }) => {
  const presentation = createPresentation({ conversationContext: currentContext });
  expect(presentation.normalizeStreamingText({ text })).toEqual({
    text: expected ?? text,
    skip: false,
  });
});

type PreviewCase = [name: string, text: string, expected: string | null, silent?: boolean];
it.each([
  ...[
    "visible answer",
    "N",
    "NO_REPLY",
    '{"action":"NO_REPLY"}',
    "NO_REPLY\nVisible answer",
    ".NO_",
  ].map((text): PreviewCase => [text, text, text]),
  ...["HEARTBEAT_OK", "  \n", "[tool calls omitted]"].map((text): PreviewCase => [
    JSON.stringify(text),
    text,
    null,
  ]),
  [
    "heartbeat with visible suffix",
    "HEARTBEAT_OK visible after heartbeat",
    "visible after heartbeat",
  ],
  ["silent turn", "visible", null, true],
  [
    "large punctuation-prefixed preview",
    `.NOTE: ${"ordinary text ".repeat(10_000)}`,
    `.NOTE: ${"ordinary text ".repeat(10_000)}`,
  ],
] satisfies PreviewCase[])(
  "presents prepared CLI text: %s",
  async (_name, text, expected, silentExpected) => {
    const onPartialReply = vi.fn<NonNullable<GetReplyOptions["onPartialReply"]>>();
    const presentation = createPresentation({ onPartialReply, silentExpected });
    await presentation.presentPartialReply({ text }, "cli");
    expect(onPartialReply.mock.calls.map(([payload]) => payload.text)).toEqual(
      expected === null ? [] : [expected],
    );
    expect(presentation.normalizeStreamingText({ text })).toEqual(
      expected === null ? { skip: true } : { text: expected, skip: false },
    );
  },
);

it("keeps media sendable without emitting an empty text preview", async () => {
  const onPartialReply = vi.fn<NonNullable<GetReplyOptions["onPartialReply"]>>();
  const presentation = createPresentation({ onPartialReply });
  const payload = { mediaUrls: ["https://example.invalid/image.png"] };
  await presentation.presentPartialReply(payload, "cli");
  expect(onPartialReply).not.toHaveBeenCalled();
  expect(presentation.normalizeStreamingText(payload)).toEqual({ text: undefined, skip: false });
});

const earlyFileCases: {
  name: string;
  to?: string;
  answers?: string[];
  asVoice?: true;
  rewrite?: string;
  remove?: true;
  partial?: true;
  unhashed?: true;
  laterTurn?: true;
  askedAgain?: true;
  expected: ReplyPayload[];
}[] = [
  { name: "the unchanged file", expected: [] },
  { name: "the unchanged file as a voice message", asVoice: true, expected: [] },
  { name: "a rewritten file", rewrite: "newer", expected: [{ mediaUrls: ["report.ogg"] }] },
  {
    name: "a rewritten file of another size",
    rewrite: "a longer version",
    expected: [{ mediaUrls: ["report.ogg"] }],
  },
  {
    name: "the unchanged file with tagged speech",
    answers: ["[[tts:text]]Spoken.[[/tts:text]]\nMEDIA:report.ogg"],
    expected: [{ text: expect.stringContaining("Spoken.") }],
  },
  { name: "a deleted file", remove: true, expected: [{ mediaUrls: ["report.ogg"] }] },
  {
    name: "a file sent to another chat",
    to: "channel:C2",
    expected: [{ mediaUrls: ["report.ogg"] }],
  },
  {
    name: "a file whose send failed partway",
    partial: true,
    expected: [{ mediaUrls: ["report.ogg"] }],
  },
  {
    name: "a file sent without a hash",
    unhashed: true,
    expected: [{ mediaUrls: ["report.ogg"] }],
  },
  {
    name: "the same file in a later turn",
    laterTurn: true,
    expected: [{ mediaUrls: ["report.ogg"] }],
  },
  {
    name: "the same file after the person wrote again mid-run",
    askedAgain: true,
    expected: [{ text: "On it." }, { mediaUrls: ["report.ogg"] }],
  },
  {
    name: "an explicit reply with the file",
    answers: ["[[reply_to:other-message]]\nMEDIA:report.ogg"],
    expected: [{ mediaUrls: ["report.ogg"], replyToId: "other-message" }],
  },
  {
    name: "one sent and one new file with text",
    answers: ["Both files.\nMEDIA:report.ogg\nMEDIA:other.ogg"],
    expected: [{ text: "Both files.", mediaUrls: ["other.ogg"] }],
  },
  {
    name: "new files before and after the sent file",
    answers: ["MEDIA:other.ogg", "MEDIA:report.ogg", "MEDIA:last.ogg"],
    expected: [{ mediaUrls: ["other.ogg"] }, { mediaUrls: ["last.ogg"] }],
  },
];

describe.each([false, true])("early delivery after a sent file, streaming=%s", (streaming) => {
  it.each(earlyFileCases)(
    "$name",
    async ({
      to = "channel:C1",
      answers = ["MEDIA:report.ogg"],
      asVoice,
      rewrite,
      remove,
      partial,
      unhashed,
      laterTurn,
      askedAgain,
      expected,
    }) => {
      await withTempDir("openclaw-early-file-", async (dir) => {
        const inDir = (text: string) => text.replace(/\w+\.ogg/g, (name) => path.join(dir, name));
        const report = inDir("report.ogg");
        await fs.writeFile(report, "first");
        const delivered: ReplyPayload[] = [];
        const onBlockReply = (payload: ReplyPayload) => {
          delivered.push(payload);
        };
        const pipeline = streaming
          ? createBlockReplyPipeline({ onBlockReply, timeoutMs: 0 })
          : null;
        const presentation = createPresentation({
          onBlockReply,
          pipeline,
          streaming,
          workspaceDir: dir,
        });
        const createTurn = () =>
          createSubscribedSessionHarness({
            runId: "early-file",
            sessionKey: "agent:main:slack:channel:c1",
            onBlockReply: presentation.blockReplyHandler,
            blockReplyBreak: "message_end",
            messageChannel: "slack",
            currentChannelId: "channel:C1",
            currentMessagingTarget: "channel:C1",
          });
        let turn = createTurn();
        const tool = { toolName: "message", toolCallId: "send" };
        turn.emit({
          type: "tool_execution_start",
          ...tool,
          args: { action: "send", to, media: report, final: false, asVoice },
        });
        const details = {
          messageDelivery: {
            status: "settled",
            partialDelivery: partial === true,
            createdThreadIds: [],
            ...(unhashed
              ? {}
              : { [sentMediaDigestsKey]: new Map([[report, `5:${sha256Hex("first")}`]]) }),
          },
        };
        recordEmbeddedToolReceipt(turn.session.sessionManager, tool.toolCallId, details, true);
        turn.emit({
          type: "tool_execution_end",
          ...tool,
          isError: false,
          result: { content: [], details },
        });
        await vi.waitFor(() =>
          expect(turn.subscription.getMessagingToolSentTargets()).toHaveLength(1),
        );
        if (rewrite) {
          await fs.writeFile(report, rewrite);
        }
        if (remove) {
          await fs.rm(report);
        }
        if (laterTurn) {
          turn = createTurn();
        }
        if (askedAgain) {
          emitMessageStartAndEndForAssistantText({ emit: turn.emit, text: "On it." });
          turn.emit({
            type: "message_end",
            message: { role: "user", content: "Send it again.", timestamp: 1 },
          });
        }
        for (const answer of answers) {
          const text = `${asVoice ? "[[audio_as_voice]]\n" : ""}${inDir(answer)}`;
          emitMessageStartAndEndForAssistantText({ emit: turn.emit, text });
        }
        turn.emit({ type: "agent_end" });
        await turn.subscription.waitForPendingEvents();
        await pipeline?.flush({ force: true });
        pipeline?.stop();
        presentation.typing.cleanup();
        const early = streaming ? expected : expected.filter((payload) => payload.mediaUrls);
        expect(delivered).toHaveLength(early.length);
        expect(delivered).toMatchObject(early.map(({ mediaUrls: _files, ...rest }) => rest));
        expect(delivered.map(({ mediaUrls }) => mediaUrls)).toEqual(
          early.map(({ mediaUrls }) => mediaUrls?.map(inDir)),
        );
      });
    },
  );
});

it.each([
  {
    name: "buttons",
    extra: {
      presentation: {
        blocks: [
          {
            type: "buttons",
            buttons: [{ label: "Yes", action: { type: "callback", value: "yes" } }],
          },
        ],
      },
    },
  },
  {
    name: "a card",
    extra: { presentation: { title: "Report", blocks: [{ type: "text", text: "Ready." }] } },
  },
  { name: "a location", extra: { location: { latitude: 17.4, longitude: 78.5 } } },
  { name: "channel data", extra: { channelData: { slack: { blocks: ["custom"] } } } },
  { name: "an error flag", extra: { isError: true }, early: "whole" },
  { name: "speech", extra: {}, speech: "Spoken.", early: "whole" },
] as { name: string; extra: Partial<ReplyPayload>; speech?: string; early?: "whole" }[])(
  "keeps $name when the reply repeats a sent file",
  async ({ extra, speech, early }) => {
    await withTempDir("openclaw-reply-extra-", async (dir) => {
      const file = path.join(dir, "report.ogg");
      await fs.writeFile(file, "first");
      const reply = () =>
        setReplyPayloadMetadata({ mediaUrls: [file], ...extra } as ReplyPayload, {
          sentMediaDigests: new Map([[file, `5:${sha256Hex("first")}`]]),
          ...(speech ? { tts: { tagged: true, text: speech } } : {}),
        });
      const onBlockReply = vi.fn();
      const presentation = createPresentation({
        onBlockReply,
        streaming: false,
        workspaceDir: dir,
      });
      await presentation.blockReplyHandler?.(reply());
      presentation.typing.cleanup();
      const onDeliveredTerminalDuplicate = vi.fn();
      const final = filterMessagingToolReplyPayload({
        payload: reply(),
        messageProvider: "slack",
        originatingTo: "channel:C1",
        messagingToolSentTargets: [
          { tool: "message", provider: "slack", to: "channel:C1", mediaUrls: [file] },
        ],
        onDeliveredTerminalDuplicate,
      });
      expect(onBlockReply).toHaveBeenCalledTimes(1);
      const [block] = onBlockReply.mock.calls[0] ?? [];
      expect(block).toMatchObject(extra);
      expect(block.mediaUrls).toEqual(early === "whole" ? [file] : undefined);
      expect(final).toHaveLength(1);
      expect(final[0]).toMatchObject(extra);
      expect(final[0]?.mediaUrls).toBeUndefined();
      expect(onDeliveredTerminalDuplicate).not.toHaveBeenCalled();
      for (const payload of [block, final[0]]) {
        expect(getReplyPayloadMetadata(payload)?.tts?.text).toBe(speech);
      }
    });
  },
);
