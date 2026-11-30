import {
  decodeClientAudioFrame,
  encodeServerAudioFrame,
  FrameCodecError,
  type ClientControlMessage,
  type ServerControlMessage,
} from "@core/protocol";
import { ClockSyncTracker, TimelineTracker } from "@core/timeline";
import type { Clock, VoiceSession } from "@ports/index";
import type { InMemoryDatabase } from "@db/in-memory-store";
import { AudioTee } from "./audio-tee";

/**
 * Per-Interview Single-Writer Mailbox Actor (Handbook §10.4.2, Rules R1–R10).
 *
 * - R1: Events are processed sequentially to completion, with no async DB awaits in the audio path.
 * - R2: Stamp on arrival (epoch, generationId).
 * - R3: Check on departure (stale_audio_dropped).
 * - R5: Old epochs are dead (epoch_conflict_total).
 * - R6: Deduplicate by natural keys (seq).
 */

export const MAX_OUTBOUND_AUDIO_FRAMES = 150; // 3 s @ 20 ms chunks

export type GatewayCounters = {
  staleAudioDropped: number;
  staleEventCount: number;
  epochConflictCount: number;
  duplicatesIgnored: number;
  malformedFramesRejected: number;
  outboundQueueOverflows: number;
  providerBackpressureEvents: number;
  firstAudioWatchdogFires: number;
};

export interface ClientSocketSink {
  sendBinary(frame: Uint8Array): void;
  sendControl(msg: ServerControlMessage): void;
  close(code: number, reason: string): void;
}

export class InterviewMailbox {
  public epoch = 1;
  public generationId = 1;
  private outboundSeq = 0;
  private outboundAudioQueue: { generationId: number; pcm24k: Uint8Array }[] = [];
  private readonly timeline = new TimelineTracker();
  private readonly clockSync = new ClockSyncTracker(8);
  public readonly tee: AudioTee;
  public readonly counters: GatewayCounters = {
    staleAudioDropped: 0,
    staleEventCount: 0,
    epochConflictCount: 0,
    duplicatesIgnored: 0,
    malformedFramesRejected: 0,
    outboundQueueOverflows: 0,
    providerBackpressureEvents: 0,
    firstAudioWatchdogFires: 0,
  };

  private queue: (() => void)[] = [];
  private draining = false;
  private firstAudioWatchdogTimer: unknown = null;
  private unsubscribes: (() => void)[] = [];
  private closed = false;

  constructor(
    public readonly interviewId: string,
    private readonly db: InMemoryDatabase,
    private readonly provider: VoiceSession,
    private readonly clock: Clock,
    private sink: ClientSocketSink,
    teeKey?: Uint8Array,
  ) {
    this.tee = new AudioTee(teeKey);
    this.bindProvider();
  }

  private bindProvider(): void {
    // R2: Stamp provider events on arrival with (epoch, generationId)
    this.unsubscribes.push(
      this.provider.on("audio", (ev) => {
        const stampedEpoch = this.epoch;
        const stampedGen = ev.generationId;
        this.enqueue(() => this.onProviderAudio(stampedEpoch, stampedGen, ev.pcm24k));
      }),
    );

    this.unsubscribes.push(
      this.provider.on("interrupted", (ev) => {
        const stampedEpoch = this.epoch;
        this.enqueue(() => this.onProviderInterrupted(stampedEpoch, ev.generationId));
      }),
    );

    this.unsubscribes.push(
      this.provider.on("turnComplete", (ev) => {
        const stampedEpoch = this.epoch;
        this.enqueue(() => this.onProviderTurnComplete(stampedEpoch, ev.generationId));
      }),
    );

    this.unsubscribes.push(
      this.provider.on("transcript", (ev) => {
        this.enqueue(() => {
          this.sink.sendControl({
            type: "transcript_hint",
            side: ev.side,
            text: ev.text,
            final: ev.final,
          });
        });
      }),
    );
  }

  /**
   * R1: Sequential mailbox drain.
   */
  private enqueue(task: () => void): void {
    if (this.closed) return;
    this.queue.push(task);
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length > 0) {
        const next = this.queue.shift()!;
        next();
      }
    } finally {
      this.draining = false;
    }
  }

  onBrowserBinaryFrame(epoch: number, raw: Uint8Array): void {
    this.enqueue(() => {
      // R5: Old epochs are dead
      if (epoch !== this.epoch) {
        this.counters.epochConflictCount++;
        return;
      }

      let frame;
      try {
        frame = decodeClientAudioFrame(raw);
      } catch (err) {
        if (err instanceof FrameCodecError) {
          this.counters.malformedFramesRejected++;
          this.sink.sendControl({
            type: "error",
            code: "bad_frame",
            retryable: false,
            message: err.message,
          });
          this.sink.close(4400, err.message);
          return;
        }
        throw err;
      }

      const sampleCount = Math.floor(frame.pcm16.byteLength / 2);
      const ingest = this.timeline.ingestFrame(frame.seq, frame.sampleIndex16k, sampleCount);
      if (ingest.action === "duplicate") {
        this.counters.duplicatesIgnored++;
        return;
      }
      if (ingest.action === "out_of_order") {
        return;
      }

      if (ingest.gap) {
        this.db.appendSessionEvent({
          interviewId: this.interviewId,
          epoch: this.epoch,
          seq: frame.seq,
          kind: ingest.gap.kind,
          sampleIndex16k: ingest.gap.startSample,
          payload: { durationMs: ingest.gap.durationMs },
        });
      }

      // Tee candidate audio + forward to provider
      this.tee.enqueue(frame.sampleIndex16k, frame.pcm16);
      this.provider.sendAudio(frame.pcm16);
    });
  }

  onBrowserControl(epoch: number, msg: ClientControlMessage): void {
    this.enqueue(() => {
      if (epoch !== this.epoch) {
        this.counters.epochConflictCount++;
        return;
      }

      switch (msg.type) {
        case "ping":
          this.sink.sendControl({ type: "pong", t: msg.t });
          break;
        case "clock_sync": {
          const t1 = this.clock.monotonicMs();
          const t2 = this.clock.monotonicMs();
          this.sink.sendControl({ type: "clock_sync_reply", t0: msg.t0, t1, t2 });
          break;
        }
        case "clock_sync_reply":
          if (msg.t1 !== undefined && msg.t2 !== undefined) {
            this.clockSync.recordExchange(msg.t0, msg.t1, msg.t2, this.clock.monotonicMs());
          }
          break;
        case "vad":
          this.db.appendSessionEvent({
            interviewId: this.interviewId,
            epoch: this.epoch,
            seq: this.outboundSeq++,
            kind: `vad.${msg.state}`,
            sampleIndex16k: BigInt(msg.sampleIndex16k),
            payload: {},
          });
          if (msg.state === "speech_end") {
            this.armFirstAudioWatchdog();
          }
          break;
        case "playback_mark":
          this.db.appendSessionEvent({
            interviewId: this.interviewId,
            epoch: this.epoch,
            seq: this.outboundSeq++,
            kind: `playback.${msg.state}`,
            sampleIndex16k: null,
            payload: {
              generationId: msg.generationId,
              samplesPlayed24k: msg.samplesPlayed24k,
            },
          });
          break;
      }
    });
  }

  private onProviderAudio(stampedEpoch: number, stampedGen: number, pcm24k: Uint8Array): void {
    if (stampedEpoch !== this.epoch || stampedGen !== this.generationId) {
      this.counters.staleAudioDropped++;
      return;
    }

    this.clearFirstAudioWatchdog();

    if (this.outboundAudioQueue.length >= MAX_OUTBOUND_AUDIO_FRAMES) {
      this.outboundAudioQueue.shift();
      this.counters.outboundQueueOverflows++;
    }
    this.outboundAudioQueue.push({ generationId: stampedGen, pcm24k });
    this.flushOutboundAudio();
  }

  /**
   * R3: Check on departure. Any frame whose generationId !== current generationId is dropped.
   */
  flushOutboundAudio(): void {
    while (this.outboundAudioQueue.length > 0) {
      const item = this.outboundAudioQueue.shift()!;
      if (item.generationId !== this.generationId) {
        this.counters.staleAudioDropped++;
        continue;
      }
      const frame = encodeServerAudioFrame({
        flags: 0,
        seq: this.outboundSeq++,
        generationId: item.generationId,
        pcm24k: item.pcm24k,
      });
      this.sink.sendBinary(frame);
    }
  }

  private onProviderInterrupted(stampedEpoch: number, _interruptedGenId: number): void {
    if (stampedEpoch !== this.epoch) {
      this.counters.staleEventCount++;
      return;
    }

    // Increment generationId, purge queued outbound chunks, notify browser to flush
    this.generationId += 1;
    const purged = this.outboundAudioQueue.length;
    this.outboundAudioQueue = [];
    this.counters.staleAudioDropped += purged;

    this.sink.sendControl({
      type: "interrupted",
      generationId: this.generationId,
    });
  }

  private onProviderTurnComplete(stampedEpoch: number, turnGenId: number): void {
    if (stampedEpoch !== this.epoch) {
      this.counters.staleEventCount++;
      return;
    }
    if (turnGenId < this.generationId) {
      this.counters.staleEventCount++;
    }
    this.sink.sendControl({
      type: "turn_complete",
      turnId: `turn-${turnGenId}`,
      generationId: turnGenId,
    });
  }

  /**
   * Reconnect under a new epoch (Trace 5).
   */
  reconnect(newSink: ClientSocketSink): number {
    this.epoch = this.db.incrementEpoch(this.interviewId);
    this.sink = newSink;
    this.timeline.resetEpoch();
    this.outboundAudioQueue = [];
    return this.epoch;
  }

  private armFirstAudioWatchdog(): void {
    this.clearFirstAudioWatchdog();
    this.firstAudioWatchdogTimer = this.clock.setTimeout(() => {
      this.enqueue(() => {
        this.counters.firstAudioWatchdogFires++;
        // Supersede overdue generation
        this.generationId += 1;
        this.provider.sendDirective({
          kind: "nudge",
          instruction: "Continue the interview with the next prompt.",
        });
      });
    }, 8_000);
  }

  private clearFirstAudioWatchdog(): void {
    if (this.firstAudioWatchdogTimer !== null) {
      this.clock.clearTimeout(this.firstAudioWatchdogTimer);
      this.firstAudioWatchdogTimer = null;
    }
  }

  async close(reason: string): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.clearFirstAudioWatchdog();
    for (const unsub of this.unsubscribes) unsub();
    this.unsubscribes = [];
    this.tee.closeAndSeal();
    await this.provider.close(reason);
  }
}
