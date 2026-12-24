import { classifyAttachmentBytes } from "@openclaw/media-core/attachment-classify";

export async function classifyReadAttachment(buffer: Buffer) {
  const header = buffer.toString("latin1", 0, 4);
  const id3 = header.startsWith("ID3");
  if (id3 || header === "caff" || header === "fLaC" || header === "OggS") {
    const binary = buffer
      .subarray(0, 16)
      .some((byte) => byte < 32 && byte !== 9 && byte !== 10 && byte !== 13);
    if (!binary) {
      return undefined;
    }
    if (id3) {
      return { class: "audio", mime: "audio/mpeg" } as const;
    }
  }
  return classifyAttachmentBytes({ buffer });
}

export async function hasAudioSamples(buffer: Buffer, mimeType: "audio/wav" | "audio/mpeg") {
  const { parseBuffer } = await import("music-metadata");
  try {
    const { format } = await parseBuffer(
      buffer,
      { mimeType, size: buffer.length },
      { skipCovers: true },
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
