import type { Clock } from "@ports/index";

/**
 * Canonical 16 kHz Sample-Index Timeline & NTP-Style Clock Sync (Handbook §5.6, §A.4.3).
 *
 * Candidate evidence is indexed by sample number at 16 kHz since interview start.
 * Wall clocks are used only for latency measurement (M1–M4) and stage breakdowns.
 */

export const SAMPLE_RATE_16K = 16_000;
export const SAMPLES_PER_20MS = 320;
export const SHORT_GAP_SILENCE_FILL_MS = 200;
export const SHORT_GAP_MAX_SAMPLES = (SHORT_GAP_SILENCE_FILL_MS * SAMPLE_RATE_16K) / 1000; // 3200 samples

export function samplesToMs(samples: number | bigint): number {
  return Number(samples) / 16;
}

export function msToSamples(ms: number): number {
  return Math.round(ms * 16);
}

export type ClockSyncSample = {
  t0: number;
  t1: number;
  t2: number;
  t3: number;
  offsetMs: number;
  rttMs: number;
};

/**
 * NTP-style clock offset tracker keeping the minimum-RTT sample among the last 8 exchanges (§A.4.3).
 * offset = ((t1 - t0) + (t2 - t3)) / 2
 * rtt    = (t3 - t0) - (t2 - t1)
 */
export class ClockSyncTracker {
  private readonly samples: ClockSyncSample[] = [];
  private readonly windowSize: number;

  constructor(windowSize = 8) {
    this.windowSize = windowSize;
  }

  recordExchange(t0: number, t1: number, t2: number, t3: number): ClockSyncSample {
    const offsetMs = (t1 - t0 + (t2 - t3)) / 2;
    const rttMs = Math.max(0, t3 - t0 - (t2 - t1));
    const sample: ClockSyncSample = { t0, t1, t2, t3, offsetMs, rttMs };
    this.samples.push(sample);
    if (this.samples.length > this.windowSize) {
      this.samples.shift();
    }
    return sample;
  }

  bestEstimate(): ClockSyncSample | null {
    if (this.samples.length === 0) return null;
    let best = this.samples[0]!;
    for (let i = 1; i < this.samples.length; i++) {
      if (this.samples[i]!.rttMs < best.rttMs) {
        best = this.samples[i]!;
      }
    }
    return best;
  }

  /**
   * Maximum asymmetric-delay error bound is rttMs / 2 (§A.4.3).
   */
  maxAsymmetryBoundMs(): number | null {
    const best = this.bestEstimate();
    return best ? best.rttMs / 2 : null;
  }
}

export type GapRecord = {
  startSample: bigint;
  endSample: bigint;
  durationMs: number;
  kind: "silence_filled" | "evidence_gap";
};

/**
 * Tracks sequence numbers and sample indices per epoch to detect duplicates and gaps (T-A3, T-A4).
 */
export class TimelineTracker {
  private lastSeq = -1;
  private expectedNextSample = 0n;
  public readonly gaps: GapRecord[] = [];
  public duplicatesIgnored = 0;

  resetEpoch(): void {
    this.lastSeq = -1;
  }

  /**
   * Validate an incoming frame's (seq, sampleIndex16k, sampleCount).
   * Returns "accept" | "duplicate" | "out_of_order".
   */
  ingestFrame(
    seq: number,
    sampleIndex16k: bigint,
    sampleCount: number,
  ): { action: "accept" | "duplicate" | "out_of_order"; gap?: GapRecord } {
    if (seq === this.lastSeq || seq < this.lastSeq) {
      if (seq === this.lastSeq) {
        this.duplicatesIgnored++;
        return { action: "duplicate" };
      }
      return { action: "out_of_order" };
    }

    this.lastSeq = seq;
    let gap: GapRecord | undefined;

    if (sampleIndex16k > this.expectedNextSample) {
      const missingSamples = sampleIndex16k - this.expectedNextSample;
      const durationMs = samplesToMs(missingSamples);
      gap = {
        startSample: this.expectedNextSample,
        endSample: sampleIndex16k,
        durationMs,
        kind: missingSamples <= BigInt(SHORT_GAP_MAX_SAMPLES) ? "silence_filled" : "evidence_gap",
      };
      this.gaps.push(gap);
    }

    const endSample = sampleIndex16k + BigInt(sampleCount);
    if (endSample > this.expectedNextSample) {
      this.expectedNextSample = endSample;
    }

    return gap ? { action: "accept", gap } : { action: "accept" };
  }

  recordDisconnectGap(fromSample: bigint, toSample: bigint): GapRecord | null {
    if (toSample <= fromSample) return null;
    const gap: GapRecord = {
      startSample: fromSample,
      endSample: toSample,
      durationMs: samplesToMs(toSample - fromSample),
      kind: "evidence_gap",
    };
    this.gaps.push(gap);
    if (toSample > this.expectedNextSample) {
      this.expectedNextSample = toSample;
    }
    return gap;
  }

  getExpectedNextSample(): bigint {
    return this.expectedNextSample;
  }

  totalEvidenceGapMs(): number {
    let total = 0;
    for (const g of this.gaps) {
      if (g.kind === "evidence_gap") total += g.durationMs;
    }
    return total;
  }
}

/* ------------------------------------------------------------------ */
/* Clock Implementations (R10)                                        */
/* ------------------------------------------------------------------ */

export class SystemClock implements Clock {
  private readonly startHrNs = process.hrtime.bigint();

  nowMs(): number {
    return Date.now();
  }

  monotonicMs(): number {
    return Number(process.hrtime.bigint() - this.startHrNs) / 1_000_000;
  }

  setTimeout(fn: () => void, delayMs: number): unknown {
    return globalThis.setTimeout(fn, delayMs);
  }

  clearTimeout(handle: unknown): void {
    globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
  }
}

export class FakeClock implements Clock {
  private currentMs: number;
  private timers: { id: number; fireAt: number; fn: () => void }[] = [];
  private nextId = 1;

  constructor(initialMs = 1_700_000_000_000) {
    this.currentMs = initialMs;
  }

  nowMs(): number {
    return this.currentMs;
  }

  monotonicMs(): number {
    return this.currentMs;
  }

  setTimeout(fn: () => void, delayMs: number): number {
    const id = this.nextId++;
    this.timers.push({ id, fireAt: this.currentMs + delayMs, fn });
    this.timers.sort((a, b) => a.fireAt - b.fireAt);
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((t) => t.id !== handle);
  }

  advanceBy(ms: number): void {
    const target = this.currentMs + ms;
    while (this.timers.length > 0 && this.timers[0]!.fireAt <= target) {
      const next = this.timers.shift()!;
      this.currentMs = next.fireAt;
      next.fn();
    }
    this.currentMs = target;
  }
}
