import type { AudioContent, ProviderContext, ProviderMessage } from "@openclaw/ai/provider-types";
import type { TextContent } from "@openclaw/llm-core";
import { MAX_AUDIO_BYTES } from "@openclaw/media-core/constants";
import type { ReadToolOptions } from "./sessions/tools/read.js";

type Clip = Parameters<NonNullable<ReadToolOptions["onReadAudio"]>>[0];
type Marker = { text: string };
const attempts = new WeakMap<AbortSignal, WeakMap<Marker, Clip>>();
const markers = new WeakMap<TextContent, Marker>();

export function isReadAudioBlock(block: TextContent) {
  return markers.get(block)?.text === block.text;
}

export function transferReadAudioMarker(source: TextContent, target: TextContent) {
  const marker = markers.get(source);
  if (marker && source.text === marker.text && target.text === marker.text) {
    markers.set(target, marker);
  }
}

export function createReadAudioReceiver(
  owner: AbortSignal,
  enabled: boolean | undefined,
  supportsAudio: boolean | undefined,
): ReadToolOptions["onReadAudio"] {
  if (!enabled || !supportsAudio) {
    return undefined;
  }
  const clips = attempts.get(owner) ?? new WeakMap<Marker, Clip>();
  attempts.set(owner, clips);
  let remaining = MAX_AUDIO_BYTES;
  return (clip) => {
    owner.throwIfAborted();
    if (clip.data.length > remaining) {
      return {
        type: "text",
        text: "Audio omitted: recording limit reached. Read a shorter clip in a new turn.",
      };
    }
    remaining -= clip.data.length;
    const block: TextContent = {
      type: "text",
      text: `Read ${clip.mimeType} recording. Sound is available only in this turn.`,
    };
    const marker = { text: block.text };
    markers.set(block, marker);
    clips.set(marker, clip);
    return block;
  };
}

export function projectReadAudio(
  context: ProviderContext,
  owner: AbortSignal,
  budget: { remaining: number },
) {
  const clips = attempts.get(owner);
  if (!clips || owner.aborted) {
    return undefined;
  }
  let insertions: Map<number, ProviderMessage> | undefined;
  let content: (TextContent | AudioContent)[] = [];
  for (const [index, message] of context.messages.entries()) {
    if (message.role !== "toolResult") {
      continue;
    }
    if (!message.isError && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block?.type !== "text") {
          continue;
        }
        const marker = markers.get(block);
        const clip = marker && marker.text === block.text && clips.get(marker);
        if (!clip) {
          continue;
        }
        owner.throwIfAborted();
        if (clip.data.length > budget.remaining) {
          content.push({
            type: "text",
            text: "Audio omitted: recording history limit reached. Read a shorter clip.",
          });
          continue;
        }
        budget.remaining -= clip.data.length;
        content.push(
          { type: "text", text: `Recording from tool result ${message.toolCallId}:` },
          { type: "audio", mimeType: clip.mimeType, data: clip.data.toString("base64") },
        );
      }
    }
    if (content.length && context.messages[index + 1]?.role !== "toolResult") {
      insertions ??= new Map();
      insertions.set(index, {
        role: "user",
        synthetic: true,
        readAudio: true,
        content,
        timestamp: message.timestamp,
      });
      content = [];
    }
  }
  return insertions;
}
