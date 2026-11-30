import { z } from "zod";

/**
 * WebSocket Binary & Control Protocol (Handbook §8.4).
 *
 * Binary frames use big-endian layout:
 * - Browser -> Gateway (0x01): 14-byte header + 640 bytes (320 samples @ 16 kHz PCM16) = 654 bytes
 * - Gateway -> Browser (0x02): 12-byte header + up to 9,600 bytes (<= 200 ms @ 24 kHz PCM16)
 */

export const FRAME_TYPE_CLIENT_AUDIO = 0x01;
export const FRAME_TYPE_SERVER_AUDIO = 0x02;

export const CLIENT_FRAME_HEADER_BYTES = 14;
export const CLIENT_FRAME_PCM_BYTES = 640; // 20 ms * 16,000 Hz * 2 bytes
export const CLIENT_FRAME_MAX_BYTES = 4096; // T-A2: > 4 KB rejected

export const SERVER_FRAME_HEADER_BYTES = 12;
export const SERVER_FRAME_MAX_PCM_BYTES = 9600; // 200 ms * 24,000 Hz * 2 bytes

export const FLAG_CAPTURE_GAP = 0x01;

export const WS_CLOSE_CODES = {
  NORMAL: 1000,
  BAD_FRAME: 4400,
  AUTH_FAILED: 4401,
  HEARTBEAT_TIMEOUT: 4408,
  EPOCH_CONFLICT: 4409,
  RATE_LIMIT: 4429,
} as const;

export type ClientAudioFrame = {
  type: typeof FRAME_TYPE_CLIENT_AUDIO;
  flags: number;
  seq: number;
  sampleIndex16k: bigint;
  pcm16: Uint8Array;
};

export type ServerAudioFrame = {
  type: typeof FRAME_TYPE_SERVER_AUDIO;
  flags: number;
  seq: number;
  generationId: number;
  reserved: number;
  pcm24k: Uint8Array;
};

export class FrameCodecError extends Error {
  constructor(
    public readonly code:
      | "INVALID_TYPE"
      | "TOO_SHORT"
      | "TOO_LARGE"
      | "ODD_PCM_BYTES"
      | "WRONG_SAMPLE_COUNT",
    message: string,
  ) {
    super(message);
    this.name = "FrameCodecError";
  }
}

export function encodeClientAudioFrame(frame: Omit<ClientAudioFrame, "type">): Uint8Array {
  if (frame.pcm16.byteLength % 2 !== 0) {
    throw new FrameCodecError("ODD_PCM_BYTES", "PCM payload must have an even byte count");
  }
  if (CLIENT_FRAME_HEADER_BYTES + frame.pcm16.byteLength > CLIENT_FRAME_MAX_BYTES) {
    throw new FrameCodecError("TOO_LARGE", "Client audio frame exceeds 4 KB limit");
  }

  const out = new Uint8Array(CLIENT_FRAME_HEADER_BYTES + frame.pcm16.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint8(0, FRAME_TYPE_CLIENT_AUDIO);
  view.setUint8(1, frame.flags & 0xff);
  view.setUint32(2, frame.seq >>> 0, false);
  view.setBigUint64(6, frame.sampleIndex16k, false);
  out.set(frame.pcm16, CLIENT_FRAME_HEADER_BYTES);
  return out;
}

export function decodeClientAudioFrame(
  raw: Uint8Array,
  options: { strict20ms?: boolean } = {},
): ClientAudioFrame {
  if (raw.byteLength > CLIENT_FRAME_MAX_BYTES) {
    throw new FrameCodecError("TOO_LARGE", `Frame size ${raw.byteLength} exceeds ${CLIENT_FRAME_MAX_BYTES}`);
  }
  if (raw.byteLength < CLIENT_FRAME_HEADER_BYTES) {
    throw new FrameCodecError("TOO_SHORT", `Frame size ${raw.byteLength} < header ${CLIENT_FRAME_HEADER_BYTES}`);
  }

  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const type = view.getUint8(0);
  if (type !== FRAME_TYPE_CLIENT_AUDIO) {
    throw new FrameCodecError("INVALID_TYPE", `Expected client frame type 0x01, got 0x${type.toString(16)}`);
  }

  const pcmLength = raw.byteLength - CLIENT_FRAME_HEADER_BYTES;
  if (pcmLength % 2 !== 0) {
    throw new FrameCodecError("ODD_PCM_BYTES", `Odd PCM byte count: ${pcmLength}`);
  }
  if (options.strict20ms && pcmLength !== CLIENT_FRAME_PCM_BYTES) {
    throw new FrameCodecError(
      "WRONG_SAMPLE_COUNT",
      `Expected ${CLIENT_FRAME_PCM_BYTES} bytes (20ms @ 16kHz), got ${pcmLength}`,
    );
  }

  const flags = view.getUint8(1);
  const seq = view.getUint32(2, false);
  const sampleIndex16k = view.getBigUint64(6, false);
  const pcm16 = raw.slice(CLIENT_FRAME_HEADER_BYTES);

  return {
    type: FRAME_TYPE_CLIENT_AUDIO,
    flags,
    seq,
    sampleIndex16k,
    pcm16,
  };
}

export function encodeServerAudioFrame(frame: Omit<ServerAudioFrame, "type" | "reserved">): Uint8Array {
  if (frame.pcm24k.byteLength % 2 !== 0) {
    throw new FrameCodecError("ODD_PCM_BYTES", "Server PCM payload must have an even byte count");
  }
  if (frame.pcm24k.byteLength > SERVER_FRAME_MAX_PCM_BYTES) {
    throw new FrameCodecError("TOO_LARGE", "Server audio chunk exceeds 200 ms (9,600 bytes)");
  }

  const out = new Uint8Array(SERVER_FRAME_HEADER_BYTES + frame.pcm24k.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint8(0, FRAME_TYPE_SERVER_AUDIO);
  view.setUint8(1, frame.flags & 0xff);
  view.setUint32(2, frame.seq >>> 0, false);
  view.setUint32(6, frame.generationId >>> 0, false);
  view.setUint16(10, 0, false);
  out.set(frame.pcm24k, SERVER_FRAME_HEADER_BYTES);
  return out;
}

export function decodeServerAudioFrame(raw: Uint8Array): ServerAudioFrame {
  if (raw.byteLength < SERVER_FRAME_HEADER_BYTES) {
    throw new FrameCodecError("TOO_SHORT", "Server audio frame shorter than 12-byte header");
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const type = view.getUint8(0);
  if (type !== FRAME_TYPE_SERVER_AUDIO) {
    throw new FrameCodecError("INVALID_TYPE", `Expected server frame type 0x02, got 0x${type.toString(16)}`);
  }
  const pcmLength = raw.byteLength - SERVER_FRAME_HEADER_BYTES;
  if (pcmLength % 2 !== 0) {
    throw new FrameCodecError("ODD_PCM_BYTES", `Odd server PCM byte count: ${pcmLength}`);
  }
  if (pcmLength > SERVER_FRAME_MAX_PCM_BYTES) {
    throw new FrameCodecError("TOO_LARGE", `Server PCM chunk ${pcmLength} exceeds ${SERVER_FRAME_MAX_PCM_BYTES}`);
  }

  return {
    type: FRAME_TYPE_SERVER_AUDIO,
    flags: view.getUint8(1),
    seq: view.getUint32(2, false),
    generationId: view.getUint32(6, false),
    reserved: view.getUint16(10, false),
    pcm24k: raw.slice(SERVER_FRAME_HEADER_BYTES),
  };
}

/* ------------------------------------------------------------------ */
/* Control Messages (JSON text frames, §8.4.2)                        */
/* ------------------------------------------------------------------ */

export const HelloMessageSchema = z.object({
  type: z.literal("hello"),
  protocol: z.literal(1),
  ticket: z.string().min(1),
  clientId: z.string().min(1),
  capabilities: z.object({
    sampleRateHz: z.number().int().positive(),
    channels: z.literal(1),
    vad: z.boolean().optional(),
  }),
});

export const ClockSyncMessageSchema = z.object({
  type: z.enum(["clock_sync", "clock_sync_reply"]),
  t0: z.number(),
  t1: z.number().optional(),
  t2: z.number().optional(),
});

export const PlaybackMarkMessageSchema = z.object({
  type: z.literal("playback_mark"),
  generationId: z.number().int().nonnegative(),
  samplesPlayed24k: z.number().int().nonnegative(),
  state: z.enum(["started", "progress", "ended", "flushed"]),
  audioContextTime: z.number().optional(),
});

export const VadMessageSchema = z.object({
  type: z.literal("vad"),
  state: z.enum(["speech_start", "speech_end"]),
  sampleIndex16k: z.number().int().nonnegative(),
});

export const EndMessageSchema = z.object({
  type: z.literal("end"),
  idempotencyKey: z.string().min(1),
});

export const PingPongMessageSchema = z.object({
  type: z.enum(["ping", "pong"]),
  t: z.number(),
});

export const ClientControlMessageSchema = z.discriminatedUnion("type", [
  HelloMessageSchema,
  ClockSyncMessageSchema,
  PlaybackMarkMessageSchema,
  VadMessageSchema,
  EndMessageSchema,
  PingPongMessageSchema,
]);

export type ClientControlMessage = z.infer<typeof ClientControlMessageSchema>;

export type ServerControlMessage =
  | {
      type: "welcome";
      epoch: number;
      serverTimeMs: number;
      resumeFromSeq: number;
      config: Record<string, unknown>;
    }
  | {
      type: "clock_sync_reply";
      t0: number;
      t1: number;
      t2: number;
    }
  | {
      type: "state";
      status: string;
      slotIndex: number;
      remainingS: number;
      mode: "mock" | "coach";
    }
  | {
      type: "transcript_hint";
      side: "in" | "out";
      text: string;
      final: boolean;
    }
  | {
      type: "interrupted";
      generationId: number;
    }
  | {
      type: "turn_complete";
      turnId: string;
      generationId: number;
    }
  | {
      type: "error";
      code: "quota" | "provider_down" | "stale_epoch" | "bad_frame";
      retryable: boolean;
      message: string;
    }
  | {
      type: "pong";
      t: number;
    };

export const MAX_CONTROL_FRAME_BYTES = 16 * 1024;
