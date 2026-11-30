/**
 * Digital Audio Processing, Anti-Aliasing Resampler & Playback Ring Buffer
 * (Handbook §5.7, §A.10.1, §10.5 Traces 1–2).
 *
 * Pure TypeScript, zero external/vendor dependencies.
 */

export type FloatSanitizeResult = {
  pcm16: Int16Array;
  hadNonFinite: boolean;
  clippedCount: number;
};

/**
 * Converts Float32 audio [-1.0, 1.0] to signed 16-bit PCM with clamping.
 * Non-finite samples (NaN, Infinity, -Infinity) are zeroed and flagged (T-A6).
 */
export function float32ToPcm16(input: Float32Array): FloatSanitizeResult {
  const pcm16 = new Int16Array(input.length);
  let hadNonFinite = false;
  let clippedCount = 0;

  for (let i = 0; i < input.length; i++) {
    const sample = input[i]!;
    if (!Number.isFinite(sample)) {
      hadNonFinite = true;
      pcm16[i] = 0;
      continue;
    }
    if (sample >= 1.0) {
      if (sample > 1.0) clippedCount++;
      pcm16[i] = 32767;
    } else if (sample <= -1.0) {
      if (sample < -1.0) clippedCount++;
      pcm16[i] = -32768;
    } else {
      pcm16[i] = Math.round(sample * 32767);
    }
  }

  return { pcm16, hadNonFinite, clippedCount };
}

/**
 * Downmixes interleaved multi-channel Float32 audio to mono.
 */
export function downmixToMono(interleaved: Float32Array, channels: number): Float32Array {
  if (channels <= 1) return interleaved;
  const frames = Math.floor(interleaved.length / channels);
  const mono = new Float32Array(frames);
  const inv = 1 / channels;
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    const base = i * channels;
    for (let c = 0; c < channels; c++) {
      const v = interleaved[base + c]!;
      sum += Number.isFinite(v) ? v : 0;
    }
    mono[i] = sum * inv;
  }
  return mono;
}

/**
 * Blackman-Harris windowed-sinc streaming resampler.
 *
 * Preserves fractional sample phase and filter history across arbitrary chunk sizes
 * (such as 128-frame AudioWorklet render quanta) so there are zero boundary clicks
 * and stopband attenuation exceeds 60 dB (MT-4, T-A10).
 */
export class StreamingResampler {
  private readonly ratio: number; // inRate / outRate
  private readonly cutoff: number; // normalized to input Nyquist (0..1)
  private readonly halfTaps: number;
  private history: Float32Array;
  private phase = 0;
  public hadNonFinite = false;

  constructor(
    public readonly inRateHz: number,
    public readonly outRateHz: number,
    halfTaps = 32,
  ) {
    if (inRateHz <= 0 || outRateHz <= 0) {
      throw new Error(`Invalid sample rates: ${inRateHz} -> ${outRateHz}`);
    }
    this.ratio = inRateHz / outRateHz;
    // Cutoff slightly below output Nyquist (0.43 * outRate / inRate in cycles/sample)
    this.cutoff = outRateHz < inRateHz ? 0.43 * (outRateHz / inRateHz) : 0.45;
    this.halfTaps = halfTaps;
    this.history = new Float32Array(halfTaps * 2);
  }

  /**
   * Process one input block (e.g. 128 samples) and return resampled output samples.
   * Fractional phase and history are carried seamlessly to the next call.
   */
  process(input: Float32Array): Float32Array {
    if (input.length === 0) return new Float32Array(0);

    // Sanitize non-finite values before entering filter history
    const clean = new Float32Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const v = input[i]!;
      if (!Number.isFinite(v)) {
        this.hadNonFinite = true;
        clean[i] = 0;
      } else {
        clean[i] = v;
      }
    }

    const combined = new Float32Array(this.history.length + clean.length);
    combined.set(this.history, 0);
    combined.set(clean, this.history.length);

    const historyLen = this.history.length;
    const minCenter = this.halfTaps;
    const maxCenter = combined.length - this.halfTaps - 1;

    // Advance phase into the valid center range
    let pos = this.phase + historyLen - this.halfTaps;
    if (pos < minCenter) {
      pos = minCenter;
    }

    const estimatedOut = Math.max(0, Math.ceil((maxCenter - pos + 1) / this.ratio) + 2);
    const out = new Float32Array(estimatedOut);
    let outIdx = 0;

    const scale = 2 * this.cutoff;
    const windowWidth = this.halfTaps * 2;

    while (pos <= maxCenter) {
      const centerInt = Math.floor(pos);
      const frac = pos - centerInt;
      let acc = 0;
      let weightSum = 0;

      for (let k = -this.halfTaps; k <= this.halfTaps; k++) {
        const sampleIdx = centerInt + k;
        const x = k - frac;
        const n = x + this.halfTaps;

        // Blackman window over [0, 2 * halfTaps]
        const w =
          n >= 0 && n <= windowWidth
            ? 0.42 -
              0.5 * Math.cos((2 * Math.PI * n) / windowWidth) +
              0.08 * Math.cos((4 * Math.PI * n) / windowWidth)
            : 0;

        const sincArg = Math.PI * scale * x;
        const sinc = Math.abs(sincArg) < 1e-9 ? 1.0 : Math.sin(sincArg) / sincArg;
        const coeff = sinc * w;

        acc += combined[sampleIdx]! * coeff;
        weightSum += coeff;
      }

      out[outIdx++] = weightSum > 1e-9 ? acc / weightSum : 0;
      pos += this.ratio;
    }

    // Keep trailing samples for next block's filter support
    const keepLen = this.halfTaps * 2;
    this.history = combined.slice(combined.length - keepLen);
    // Express next pos relative to the start of the new input
    this.phase = pos - combined.length + this.halfTaps;

    return out.subarray(0, outIdx);
  }

  reset(): void {
    this.history.fill(0);
    this.phase = 0;
    this.hadNonFinite = false;
  }
}

/**
 * 20 ms PCM16 frame accumulator at 16 kHz (320 samples = 640 bytes per frame).
 */
export class FrameAccumulator16k {
  private buffer = new Int16Array(320);
  private filled = 0;
  private sampleIndex = 0n;

  push(samples: Int16Array): { sampleIndex16k: bigint; pcm16: Uint8Array }[] {
    const frames: { sampleIndex16k: bigint; pcm16: Uint8Array }[] = [];
    let offset = 0;

    while (offset < samples.length) {
      const take = Math.min(320 - this.filled, samples.length - offset);
      this.buffer.set(samples.subarray(offset, offset + take), this.filled);
      this.filled += take;
      offset += take;

      if (this.filled === 320) {
        const bytes = new Uint8Array(640);
        const view = new DataView(bytes.buffer);
        for (let i = 0; i < 320; i++) {
          view.setInt16(i * 2, this.buffer[i]!, true);
        }
        frames.push({
          sampleIndex16k: this.sampleIndex,
          pcm16: bytes,
        });
        this.sampleIndex += 320n;
        this.filled = 0;
      }
    }

    return frames;
  }

  currentSampleIndex(): bigint {
    return this.sampleIndex;
  }
}

/**
 * Generation-tagged Playback Ring Buffer (Handbook §5.6 step 12, §10.5 Traces 1–2, G1.4).
 *
 * Guarantees zero stale samples from a cancelled generation can ever be played after `flush`.
 */
export class PlaybackRingBuffer {
  private readonly capacitySamples: number;
  private readonly samples: Int16Array;
  private readIdx = 0;
  private writeIdx = 0;
  private count = 0;
  private currentGenerationId = 0;
  public staleChunksDropped = 0;
  public overflowSamplesDropped = 0;
  public samplesPlayedInGeneration = 0;

  constructor(capacitySamples = 24000 * 5) {
    this.capacitySamples = capacitySamples;
    this.samples = new Int16Array(capacitySamples);
  }

  get generationId(): number {
    return this.currentGenerationId;
  }

  get bufferedSamples(): number {
    return this.count;
  }

  /**
   * Push PCM16 samples tagged with a generationId.
   * Any chunk whose generationId !== currentGenerationId is dropped immediately.
   */
  pushPcm16(generationId: number, pcm16Bytes: Uint8Array): number {
    if (generationId !== this.currentGenerationId) {
      this.staleChunksDropped++;
      return 0;
    }

    const numSamples = Math.floor(pcm16Bytes.byteLength / 2);
    const view = new DataView(pcm16Bytes.buffer, pcm16Bytes.byteOffset, pcm16Bytes.byteLength);
    let written = 0;

    for (let i = 0; i < numSamples; i++) {
      if (this.count >= this.capacitySamples) {
        // Drop oldest sample to keep buffer bounded
        this.readIdx = (this.readIdx + 1) % this.capacitySamples;
        this.count--;
        this.overflowSamplesDropped++;
      }
      this.samples[this.writeIdx] = view.getInt16(i * 2, true);
      this.writeIdx = (this.writeIdx + 1) % this.capacitySamples;
      this.count++;
      written++;
    }

    return written;
  }

  /**
   * Consume up to `numSamples` for playback. Returns the generationId that produced them.
   */
  consume(numSamples: number): { generationId: number; pcm: Int16Array; nonSilent: boolean } {
    const take = Math.min(numSamples, this.count);
    const pcm = new Int16Array(take);
    let nonSilent = false;

    for (let i = 0; i < take; i++) {
      const s = this.samples[this.readIdx]!;
      pcm[i] = s;
      if (s !== 0) nonSilent = true;
      this.readIdx = (this.readIdx + 1) % this.capacitySamples;
      this.count--;
    }

    this.samplesPlayedInGeneration += take;
    return { generationId: this.currentGenerationId, pcm, nonSilent };
  }

  /**
   * Flush all queued audio and advance to `newGenerationId`.
   * Returns how many samples were played in the cancelled generation before flush.
   */
  flush(newGenerationId: number): { flushedSamples: number; playedSamples: number } {
    const flushedSamples = this.count;
    const playedSamples = this.samplesPlayedInGeneration;
    this.readIdx = 0;
    this.writeIdx = 0;
    this.count = 0;
    this.currentGenerationId = newGenerationId;
    this.samplesPlayedInGeneration = 0;
    return { flushedSamples, playedSamples };
  }
}

/**
 * Audio quality checks for T-A8 (all-zero silence) and T-A9 (full-scale clipping).
 */
export function inspectPcm16Quality(pcm16Bytes: Uint8Array): {
  sampleCount: number;
  allZero: boolean;
  clippedSamples: number;
} {
  const sampleCount = Math.floor(pcm16Bytes.byteLength / 2);
  const view = new DataView(pcm16Bytes.buffer, pcm16Bytes.byteOffset, pcm16Bytes.byteLength);
  let allZero = true;
  let clippedSamples = 0;

  for (let i = 0; i < sampleCount; i++) {
    const s = view.getInt16(i * 2, true);
    if (s !== 0) allZero = false;
    if (s === 32767 || s === -32768) clippedSamples++;
  }

  return { sampleCount, allZero, clippedSamples };
}
