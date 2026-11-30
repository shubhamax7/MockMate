import type {
  Clock,
  Directive,
  VoiceConfig,
  VoiceSession,
  VoiceSessionEventMap,
} from "@ports/index";

/**
 * Deterministic Replay VoiceSession (Handbook §10.8.4).
 *
 * Replays timed provider events against an injected Clock so every timing bug,
 * barge-in race, and GoAway reconnect can be reproduced offline without Gemini.
 */

export type ReplayProviderEvent =
  | { tMs: number; type: "audio"; generationId: number; pcmBytes?: number }
  | { tMs: number; type: "transcript"; side: "in" | "out"; text: string; final: boolean }
  | { tMs: number; type: "interrupted"; generationId: number }
  | { tMs: number; type: "generationComplete"; generationId: number }
  | { tMs: number; type: "turnComplete"; generationId: number }
  | { tMs: number; type: "goAway"; timeLeftMs: number; resumptionHandle?: string }
  | { tMs: number; type: "error"; code: string; message: string; retryable: boolean };

export class ReplayVoiceSession implements VoiceSession {
  private listeners = new Map<keyof VoiceSessionEventMap, Set<(p: never) => void>>();
  private timers: unknown[] = [];
  public readonly sentAudioFrames: Uint8Array[] = [];
  public readonly sentDirectives: Directive[] = [];
  public closedReason: string | null = null;
  public startedConfig: VoiceConfig | null = null;

  constructor(
    private readonly clock: Clock,
    private readonly script: ReplayProviderEvent[] = [],
  ) {}

  async start(cfg: VoiceConfig): Promise<void> {
    this.startedConfig = cfg;
    for (const ev of this.script) {
      const handle = this.clock.setTimeout(() => {
        this.dispatchScriptEvent(ev);
      }, ev.tMs);
      this.timers.push(handle);
    }
  }

  sendAudio(pcm16k20ms: Uint8Array): void {
    this.sentAudioFrames.push(pcm16k20ms);
  }

  sendDirective(d: Directive): void {
    this.sentDirectives.push(d);
  }

  on<K extends keyof VoiceSessionEventMap>(
    event: K,
    cb: (payload: VoiceSessionEventMap[K]) => void,
  ): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(cb as (p: never) => void);
    return () => {
      set?.delete(cb as (p: never) => void);
    };
  }

  emit<K extends keyof VoiceSessionEventMap>(event: K, payload: VoiceSessionEventMap[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const cb of set) {
      (cb as (p: VoiceSessionEventMap[K]) => void)(payload);
    }
  }

  async close(reason: string): Promise<void> {
    this.closedReason = reason;
    for (const t of this.timers) {
      this.clock.clearTimeout(t);
    }
    this.timers = [];
  }

  private dispatchScriptEvent(ev: ReplayProviderEvent): void {
    switch (ev.type) {
      case "audio": {
        const pcm24k = new Uint8Array(ev.pcmBytes ?? 960);
        // Fill non-zero deterministic pattern so nonSilent checks detect real audio
        pcm24k.fill(0x2a);
        this.emit("audio", { generationId: ev.generationId, pcm24k });
        break;
      }
      case "transcript":
        this.emit("transcript", { side: ev.side, text: ev.text, final: ev.final });
        break;
      case "interrupted":
        this.emit("interrupted", { generationId: ev.generationId });
        break;
      case "generationComplete":
        this.emit("generationComplete", { generationId: ev.generationId });
        break;
      case "turnComplete":
        this.emit("turnComplete", { generationId: ev.generationId });
        break;
      case "goAway":
        this.emit("goAway", {
          timeLeftMs: ev.timeLeftMs,
          ...(ev.resumptionHandle ? { resumptionHandle: ev.resumptionHandle } : {}),
        });
        break;
      case "error":
        this.emit("error", {
          code: ev.code,
          message: ev.message,
          retryable: ev.retryable,
        });
        break;
    }
  }
}
