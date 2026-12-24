import { isUtf8 } from "node:buffer";
import { classifyAttachmentBytes } from "@openclaw/media-core/attachment-classify";

export async function classifyReadAttachment(buffer: Buffer) {
  const attachment =
    buffer.toString("latin1", 0, 3) === "ID3"
      ? ({ class: "audio", mime: "audio/mpeg" } as const)
      : await classifyAttachmentBytes({ buffer });
  if (
    attachment.class === "audio" &&
    !buffer.subarray(0, 16).some((byte) => byte < 32 && byte !== 9 && byte !== 10 && byte !== 13) &&
    isUtf8(buffer)
  ) {
    return undefined;
  }
  return attachment;
}

export async function hasAudioSamples(buffer: Buffer, mimeType: "audio/wav" | "audio/mpeg") {
  const { parseBuffer } = await import("music-metadata");
  try {
    const { format } = await parseBuffer(
      buffer,
      { mimeType, size: buffer.length },
      { skipCovers: true, duration: mimeType === "audio/mpeg" },
    );
    if (mimeType === "audio/mpeg") {
      return format.codec?.endsWith("Layer 3") === true;
    }
    return (
      format.container === "WAVE" &&
      buffer.readUInt32LE(4) + 8 <= buffer.length &&
      (format.numberOfSamples ?? 0) >= 1
    );
  } catch {
    return false;
  }
}
