import { describe, expect, it } from "vitest";
import {
  CLIENT_FRAME_MAX_BYTES,
  decodeClientAudioFrame,
  decodeServerAudioFrame,
  encodeClientAudioFrame,
  encodeServerAudioFrame,
  FrameCodecError,
} from "@core/protocol";
import {
  float32ToPcm16,
  FrameAccumulator16k,
  inspectPcm16Quality,
  PlaybackRingBuffer,
  StreamingResampler,
} from "@core/audio";
import { ClockSyncTracker, TimelineTracker } from "@core/timeline";

function measureToneDb(signal: Float32Array, sampleRateHz: number, targetFreqHz: number): number {
  // Single-bin DFT power at targetFreqHz relative to full-scale sine
  let re = 0;
  let im = 0;
  const N = signal.length;
  for (let n = 0; n < N; n++) {
    const angle = (2 * Math.PI * targetFreqHz * n) / sampleRateHz;
    re += signal[n]! * Math.cos(angle);
    im -= signal[n]! * Math.sin(angle);
  }
  const mag = (2 * Math.hypot(re, im)) / N;
  return 20 * Math.log10(Math.max(mag, 1e-12));
}

describe("WebSocket Binary Protocol (§8.4.1, T-A1 to T-A7)", () => {
  it("round-trips a 654-byte client audio frame", () => {
    const pcm16 = new Uint8Array(640);
    pcm16[0] = 0x12;
    pcm16[639] = 0xab;
    const encoded = encodeClientAudioFrame({
      flags: 1,
      seq: 42,
      sampleIndex16k: 13440n,
      pcm16,
    });
    expect(encoded.byteLength).toBe(654);

    const decoded = decodeClientAudioFrame(encoded, { strict20ms: true });
    expect(decoded.flags).toBe(1);
    expect(decoded.seq).toBe(42);
    expect(decoded.sampleIndex16k).toBe(13440n);
    expect(decoded.pcm16[0]).toBe(0x12);
    expect(decoded.pcm16[639]).toBe(0xab);
  });

  it("T-A1: rejects odd byte length PCM frames", () => {
    const bad = new Uint8Array(14 + 639);
    bad[0] = 0x01;
    expect(() => decodeClientAudioFrame(bad)).toThrowError(FrameCodecError);
  });

  it("T-A2: rejects frames larger than 4 KB", () => {
    const huge = new Uint8Array(CLIENT_FRAME_MAX_BYTES + 2);
    huge[0] = 0x01;
    expect(() => decodeClientAudioFrame(huge)).toThrowError(FrameCodecError);
  });

  it("round-trips server audio frames with generationId", () => {
    const pcm24k = new Uint8Array(960);
    pcm24k[10] = 0x7f;
    const encoded = encodeServerAudioFrame({
      flags: 0,
      seq: 7,
      generationId: 3,
      pcm24k,
    });
    const decoded = decodeServerAudioFrame(encoded);
    expect(decoded.generationId).toBe(3);
    expect(decoded.seq).toBe(7);
    expect(decoded.pcm24k[10]).toBe(0x7f);
  });
});

describe("Audio DSP, Anti-Aliasing Resampler & Ring Buffer (MT-4, T-A6, T-A10, G1.4)", () => {
  it("T-A6: zeroes NaN and Infinity samples and flags them", () => {
    const input = new Float32Array([0.5, Number.NaN, Number.POSITIVE_INFINITY, -1.5]);
    const res = float32ToPcm16(input);
    expect(res.hadNonFinite).toBe(true);
    expect(res.clippedCount).toBe(1);
    expect(res.pcm16[1]).toBe(0);
    expect(res.pcm16[2]).toBe(0);
    expect(res.pcm16[3]).toBe(-32768);
  });

  it("MT-4 / T-A10: 48 kHz -> 16 kHz resampler attenuates 10 kHz alias below -60 dB and preserves 3 kHz", () => {
    const srIn = 48_000;
    const srOut = 16_000;
    const durationS = 1.0;
    const totalIn = srIn * durationS;

    // Generate 3 kHz in-band tone at -6 dBFS
    const inBand = new Float32Array(totalIn);
    for (let i = 0; i < totalIn; i++) {
      inBand[i] = 0.5 * Math.sin((2 * Math.PI * 3000 * i) / srIn);
    }

    const resamplerInBand = new StreamingResampler(srIn, srOut);
    const outChunks1: Float32Array[] = [];
    for (let off = 0; off < totalIn; off += 128) {
      outChunks1.push(resamplerInBand.process(inBand.subarray(off, off + 128)));
    }
    const out1 = concatFloat32(outChunks1).subarray(200); // skip initial transient
    const inBandDb = measureToneDb(out1, srOut, 3000);
    expect(inBandDb).toBeGreaterThan(-7.0); // within 1 dB of -6 dBFS

    // Generate 10 kHz out-of-band tone (would alias to |10 - 16| = 6 kHz without LPF)
    const outBand = new Float32Array(totalIn);
    for (let i = 0; i < totalIn; i++) {
      outBand[i] = 0.5 * Math.sin((2 * Math.PI * 10000 * i) / srIn);
    }
    const resamplerOutBand = new StreamingResampler(srIn, srOut);
    const outChunks2: Float32Array[] = [];
    for (let off = 0; off < totalIn; off += 128) {
      outChunks2.push(resamplerOutBand.process(outBand.subarray(off, off + 128)));
    }
    const out2 = concatFloat32(outChunks2).subarray(200);
    const aliasDb = measureToneDb(out2, srOut, 6000);
    // Input was -6 dBFS, so -60 dB relative to input is -66 dBFS
    expect(aliasDb).toBeLessThan(-66);
  });

  it("supports 44.1 kHz -> 16 kHz rational ratio (160/441) across 128-frame quanta", () => {
    const resampler = new StreamingResampler(44_100, 16_000);
    let totalOut = 0;
    const block = new Float32Array(128);
    // 344 blocks * 128 = 44,032 samples (~1 second)
    for (let b = 0; b < 344; b++) {
      totalOut += resampler.process(block).length;
    }
    expect(totalOut).toBeGreaterThan(15_800);
    expect(totalOut).toBeLessThan(16_100);
  });

  it("accumulates 20 ms 16 kHz frames (320 samples / 640 bytes)", () => {
    const acc = new FrameAccumulator16k();
    const s1 = new Int16Array(200).fill(100);
    const s2 = new Int16Array(200).fill(200);
    expect(acc.push(s1)).toHaveLength(0);
    const frames = acc.push(s2);
    expect(frames).toHaveLength(1);
    expect(frames[0]!.sampleIndex16k).toBe(0n);
    expect(frames[0]!.pcm16.byteLength).toBe(640);
  });

  it("G1.4: PlaybackRingBuffer drops stale generation chunks and yields 0 samples after flush", () => {
    const rb = new PlaybackRingBuffer();
    rb.flush(1);
    const chunk = new Uint8Array(480);
    chunk.fill(0x11);
    expect(rb.pushPcm16(1, chunk)).toBe(240);
    expect(rb.bufferedSamples).toBe(240);

    // Barge-in -> flush to generation 2
    const flushRes = rb.flush(2);
    expect(flushRes.flushedSamples).toBe(240);
    expect(rb.bufferedSamples).toBe(0);

    // Late chunk from generation 1 is rejected
    expect(rb.pushPcm16(1, chunk)).toBe(0);
    expect(rb.staleChunksDropped).toBe(1);
    expect(rb.consume(128).pcm.length).toBe(0);
  });

  it("T-A8 / T-A9: detects all-zero silence and full-scale clipping", () => {
    const silence = new Uint8Array(640);
    expect(inspectPcm16Quality(silence).allZero).toBe(true);

    const clipped = new Uint8Array(4);
    const dv = new DataView(clipped.buffer);
    dv.setInt16(0, 32767, true);
    dv.setInt16(2, -32768, true);
    const q = inspectPcm16Quality(clipped);
    expect(q.allZero).toBe(false);
    expect(q.clippedSamples).toBe(2);
  });
});

describe("Timeline & Clock Sync (T-A3, T-A4, MT-2)", () => {
  it("T-A3 / T-A4: ignores duplicates and distinguishes short silence-fill vs evidence_gap", () => {
    const tl = new TimelineTracker();
    expect(tl.ingestFrame(0, 0n, 320).action).toBe("accept");
    expect(tl.ingestFrame(0, 0n, 320).action).toBe("duplicate");
    expect(tl.duplicatesIgnored).toBe(1);

    // 100 ms gap (1600 samples) -> silence_filled
    const r1 = tl.ingestFrame(1, 320n + 1600n, 320);
    expect(r1.gap?.kind).toBe("silence_filled");

    // 500 ms gap (8000 samples) -> evidence_gap
    const r2 = tl.ingestFrame(2, 320n + 1600n + 320n + 8000n, 320);
    expect(r2.gap?.kind).toBe("evidence_gap");
    expect(tl.totalEvidenceGapMs()).toBe(500);
  });

  it("MT-2: NTP clock sync offset error equals half of asymmetric delay", () => {
    const sync = new ClockSyncTracker();
    // True offset = 0, outbound delay = 120 ms, return delay = 20 ms (100 ms asymmetry)
    const sample = sync.recordExchange(1000, 1120, 1120, 1140);
    expect(sample.rttMs).toBe(140);
    expect(sample.offsetMs).toBe(50);
    expect(sync.maxAsymmetryBoundMs()).toBe(70);
  });
});

function concatFloat32(chunks: Float32Array[]): Float32Array {
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Float32Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}
