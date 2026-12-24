import type { CodexDynamicToolCallResponse } from "./protocol.js";

type Clip = { data: Buffer; mimeType: "audio/wav" | "audio/mpeg" };
export type ReadAudioStore = ReturnType<typeof createReadAudioStore>;

export function createReadAudioStore() {
  const clips = new WeakMap<object, Clip>();
  return {
    capture: (clip: Clip) => {
      const marker = Object.freeze({
        type: "text" as const,
        text: `Audio file (${clip.mimeType}, ${clip.data.length} bytes)`,
      });
      clips.set(marker, clip);
      return marker;
    },
    accept(marker: object | undefined, response: CodexDynamicToolCallResponse) {
      if (!marker) {
        return;
      }
      const clip = clips.get(marker);
      if (clip) {
        clips.delete(marker);
        clips.set(response, clip);
      }
    },
    consume: (response: CodexDynamicToolCallResponse) => {
      const clip = clips.get(response);
      if (!clip || !response.success) {
        return undefined;
      }
      clips.delete(response);
      return {
        type: "inputAudio" as const,
        audioUrl: `data:${clip.mimeType};base64,${clip.data.toString("base64")}`,
      };
    },
  };
}
