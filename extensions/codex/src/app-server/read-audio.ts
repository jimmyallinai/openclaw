import { AgentHarnessPreflightError } from "openclaw/plugin-sdk/agent-harness-runtime";
import { estimateBase64DecodedBytes, MAX_AUDIO_BYTES } from "openclaw/plugin-sdk/media-runtime";
import { encodeCodexFrame } from "./client-message-frames.js";
import type {
  CodexDynamicToolCallOutputContentItem,
  CodexDynamicToolCallResponse,
  CodexUserInput,
} from "./protocol.js";

type Clip = { data: Buffer; mimeType: "audio/wav" | "audio/mpeg" };
export type ReadAudioStore = ReturnType<typeof createReadAudioStore>;

export function readAudioReply(
  response: CodexDynamicToolCallResponse,
  item: CodexDynamicToolCallOutputContentItem,
) {
  return { success: true, contentItems: [...response.contentItems.slice(0, -1), item] };
}

export function createReadAudioStore(reader: {
  remaining: number;
  take: (marker: object) => Clip | undefined;
}) {
  const clips = new WeakMap<object, Clip>();
  let verify: ((signal?: AbortSignal) => Promise<void>) | undefined;
  return {
    start(
      input: readonly CodexUserInput[],
      verifyDestination: (signal?: AbortSignal) => Promise<void>,
    ) {
      verify = verifyDestination;
      reader.remaining = MAX_AUDIO_BYTES;
      for (const part of input) {
        if (part.type === "audio") {
          reader.remaining -= estimateBase64DecodedBytes(part.url.slice(part.url.indexOf(",") + 1));
        }
      }
    },
    accept(marker: object | undefined, response: CodexDynamicToolCallResponse) {
      if (!marker) {
        return;
      }
      const clip = reader.take(marker);
      if (clip) {
        clips.set(response, clip);
      }
    },
    consume: async (
      response: CodexDynamicToolCallResponse,
      frame?: { id: string | number; maxFrameBytes?: number; signal?: AbortSignal },
    ): Promise<CodexDynamicToolCallOutputContentItem | undefined> => {
      const clip = clips.get(response);
      if (!clip || !response.success) {
        return undefined;
      }
      clips.delete(response);
      if (frame?.signal?.aborted) {
        return undefined;
      }
      try {
        if (!verify) {
          throw new Error("Recording destination unavailable");
        }
        await verify(frame?.signal);
      } catch (error) {
        const guidance =
          error instanceof AgentHarnessPreflightError && error.userMessage
            ? error.userMessage
            : "Could not verify the recording destination. Check your Codex account and choose a model with audio input before retrying.";
        return {
          type: "inputText" as const,
          text: `Audio omitted: ${guidance}`,
        };
      }
      if (frame?.signal?.aborted) {
        return undefined;
      }
      if (clip.data.length > reader.remaining) {
        return {
          type: "inputText" as const,
          text: "Audio omitted: recording limit reached. Read a shorter clip in a new turn.",
        };
      }
      const audio = {
        type: "inputAudio" as const,
        audioUrl: `data:${clip.mimeType};base64,`,
      };
      if (
        frame?.maxFrameBytes &&
        Buffer.byteLength(
          encodeCodexFrame({ id: frame.id, result: readAudioReply(response, audio) }),
        ) +
          4 * Math.ceil(clip.data.length / 3) >
          frame.maxFrameBytes
      ) {
        return {
          type: "inputText",
          text: "Audio omitted: recording exceeds the transport frame limit. Read a shorter clip.",
        };
      }
      audio.audioUrl += clip.data.toString("base64");
      reader.remaining -= clip.data.length;
      return audio;
    },
  };
}
