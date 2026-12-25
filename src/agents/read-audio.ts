import {
  providerAudioOmissions,
  type AudioContent,
  type ProviderContext,
  type ProviderMessage,
} from "@openclaw/ai/provider-types";
import type { TextContent } from "@openclaw/llm-core";
import { MAX_AUDIO_BYTES } from "@openclaw/media-core/constants";
import { applyPluginTextReplacements } from "./plugin-text-transforms.js";
import type { ReadToolOptions } from "./sessions/tools/read.js";

type Clip = Parameters<NonNullable<ReadToolOptions["onReadAudio"]>>[0];
type Marker = { text: string };
const attempts = new WeakMap<
  AbortSignal,
  { clips: WeakMap<Marker, Clip | null>; remaining: number }
>();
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
  const attempt = attempts.get(owner) ?? {
    clips: new WeakMap<Marker, Clip | null>(),
    remaining: MAX_AUDIO_BYTES,
  };
  attempts.set(owner, attempt);
  const capture = (clip: Clip): TextContent => {
    owner.throwIfAborted();
    if (clip.data.length > attempt.remaining) {
      return {
        type: "text",
        text: "Audio omitted: recording limit reached. Read a shorter clip in a new turn.",
      };
    }
    attempt.remaining -= clip.data.length;
    const block: TextContent = {
      type: "text",
      text: `Read ${clip.mimeType} recording. Sound is available only in this turn.`,
    };
    const marker = { text: block.text };
    markers.set(block, marker);
    attempt.clips.set(marker, clip);
    return block;
  };
  return Object.assign(capture, { remainingBytes: () => attempt.remaining });
}

export function projectReadAudio(
  context: ProviderContext,
  owner: AbortSignal,
  budget: { remaining: number },
  inputTransforms?: Parameters<typeof applyPluginTextReplacements>[1],
) {
  const attempt = attempts.get(owner);
  if (!attempt || owner.aborted) {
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
        if (!marker || marker.text !== block.text) {
          continue;
        }
        const clip = attempt.clips.get(marker);
        if (clip === undefined) {
          continue;
        }
        owner.throwIfAborted();
        if (!clip || clip.data.length > budget.remaining) {
          attempt.clips.set(marker, null);
          content.push({
            type: "text",
            text: "Audio omitted: recording history limit reached. Read a shorter clip.",
          });
          continue;
        }
        const bytes = clip.data.length;
        budget.remaining -= bytes;
        const audio: AudioContent = {
          type: "audio",
          mimeType: clip.mimeType,
          data: clip.data.toString("base64"),
        };
        providerAudioOmissions.set(audio, () => {
          if (attempt.clips.get(marker)) {
            attempt.clips.set(marker, null);
            attempt.remaining += bytes;
          }
        });
        content.push(
          {
            type: "text",
            text: `Recording from tool result ${message.toolCallId}${clip.path ? ` (${JSON.stringify(applyPluginTextReplacements(clip.path, inputTransforms))})` : ""}:`,
          },
          audio,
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
  attempt.remaining = budget.remaining;
  return insertions;
}
