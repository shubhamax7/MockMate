import crypto from "node:crypto";
import { SHORT_GAP_MAX_SAMPLES, type GapRecord } from "@core/timeline";

/**
 * Bounded, Encrypted-at-Rest Candidate Audio Tee (Handbook §5.6 step 8, §10.4.3).
 *
 * - Never blocks the live audio path (bounded queue of 5 s = 250 frames @ 20 ms).
 * - Silence-fills short gaps <= 200 ms; records `evidence_gap` for longer gaps or overflows.
 * - Encrypts chunks with AES-256-GCM before persisting to BlobStore or local file.
 */

export const TEE_MAX_QUEUE_FRAMES = 250; // 5 s @ 20 ms

export type EncryptedChunk = {
  iv: Uint8Array;
  authTag: Uint8Array;
  ciphertext: Uint8Array;
};

export class AudioTee {
  private readonly key: Buffer;
  private queue: { sampleIndex16k: bigint; pcm16: Uint8Array }[] = [];
  private closed = false;
  private expectedSample = 0n;
  private readonly plaintextChunks: Uint8Array[] = [];
  public readonly gaps: GapRecord[] = [];
  public overflowGaps = 0;

  constructor(keyBytes?: Uint8Array) {
    this.key = keyBytes ? Buffer.from(keyBytes) : crypto.randomBytes(32);
    if (this.key.byteLength !== 32) {
      throw new Error("AudioTee requires a 256-bit (32-byte) encryption key");
    }
  }

  /**
   * Non-blocking enqueue from the audio hot path.
   */
  enqueue(sampleIndex16k: bigint, pcm16: Uint8Array): boolean {
    if (this.closed) return false;
    if (this.queue.length >= TEE_MAX_QUEUE_FRAMES) {
      // Bounded overflow: drop oldest frame and record an evidence_gap
      const dropped = this.queue.shift()!;
      const droppedSamples = BigInt(Math.floor(dropped.pcm16.byteLength / 2));
      this.gaps.push({
        startSample: dropped.sampleIndex16k,
        endSample: dropped.sampleIndex16k + droppedSamples,
        durationMs: Number(droppedSamples) / 16,
        kind: "evidence_gap",
      });
      this.overflowGaps++;
    }
    this.queue.push({ sampleIndex16k, pcm16 });
    return true;
  }

  /**
   * Drains queued frames into the continuous timeline buffer, silence-filling short gaps.
   */
  flushQueue(): number {
    let processed = 0;
    while (this.queue.length > 0) {
      const item = this.queue.shift()!;
      if (item.sampleIndex16k > this.expectedSample) {
        const missing = item.sampleIndex16k - this.expectedSample;
        const kind =
          missing <= BigInt(SHORT_GAP_MAX_SAMPLES) ? "silence_filled" : "evidence_gap";
        this.gaps.push({
          startSample: this.expectedSample,
          endSample: item.sampleIndex16k,
          durationMs: Number(missing) / 16,
          kind,
        });
        if (kind === "silence_filled") {
          this.plaintextChunks.push(new Uint8Array(Number(missing) * 2));
        }
        this.expectedSample = item.sampleIndex16k;
      }

      this.plaintextChunks.push(item.pcm16);
      this.expectedSample += BigInt(Math.floor(item.pcm16.byteLength / 2));
      processed++;
    }
    return processed;
  }

  /**
   * Closes the tee (idempotent) and returns the AES-256-GCM encrypted payload + SHA-256 hash.
   */
  closeAndSeal(): {
    encrypted: EncryptedChunk;
    plaintextByteLength: number;
    sha256: string;
    gaps: GapRecord[];
  } {
    this.flushQueue();
    this.closed = true;

    const totalLen = this.plaintextChunks.reduce((acc, c) => acc + c.byteLength, 0);
    const combined = new Uint8Array(totalLen);
    let offset = 0;
    for (const c of this.plaintextChunks) {
      combined.set(c, offset);
      offset += c.byteLength;
    }

    const sha256 = crypto.createHash("sha256").update(combined).digest("hex");
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(combined), cipher.final()]);
    const authTag = cipher.getAuthTag();

    return {
      encrypted: {
        iv: new Uint8Array(iv),
        authTag: new Uint8Array(authTag),
        ciphertext: new Uint8Array(ciphertext),
      },
      plaintextByteLength: totalLen,
      sha256,
      gaps: [...this.gaps],
    };
  }

  decryptForAnalysis(encrypted: EncryptedChunk): Uint8Array {
    const decipher = crypto.createDecipheriv("aes-256-gcm", this.key, Buffer.from(encrypted.iv));
    decipher.setAuthTag(Buffer.from(encrypted.authTag));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(encrypted.ciphertext)),
      decipher.final(),
    ]);
    return new Uint8Array(plain);
  }
}
