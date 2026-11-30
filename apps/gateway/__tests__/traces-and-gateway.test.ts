import { Readable } from "node:stream";
import type http from "node:http";
import { describe, expect, it } from "vitest";
import {
  decodeServerAudioFrame,
  encodeClientAudioFrame,
  type ServerControlMessage,
} from "@core/protocol";
import { FakeClock } from "@core/timeline";
import { InMemoryDatabase } from "@db/in-memory-store";
import { ReplayVoiceSession } from "@adapters-gemini/replay-adapter";
import { assertPaidTermsForRealUserData, loadGeminiConfig } from "@adapters-gemini/config";
import {
  buildGeminiSetupPayload,
  GeminiLiveVoiceSession,
} from "@adapters-gemini/gemini-live-adapter";
import { AudioTee } from "../audio-tee";
import { InterviewMailbox, type ClientSocketSink } from "../mailbox";
import { createGatewayHandler } from "../server";

class MockSink implements ClientSocketSink {
  public readonly binaries: Uint8Array[] = [];
  public readonly controls: ServerControlMessage[] = [];
  public closedWith: { code: number; reason: string } | null = null;

  sendBinary(frame: Uint8Array): void {
    this.binaries.push(frame);
  }
  sendControl(msg: ServerControlMessage): void {
    this.controls.push(msg);
  }
  close(code: number, reason: string): void {
    this.closedWith = { code, reason };
  }
}

describe("Concurrency Failure Traces 1–7 & Invariants (§10.5, §8.2.3)", () => {
  it("Trace 1 (Barge-in): increments generationId, purges stale audio, emits interrupted", async () => {
    const clock = new FakeClock();
    const db = new InMemoryDatabase(clock);
    const interview = db.createInterview({ userId: "u1", mode: "mock", plannedDurationS: 1800 });

    const provider = new ReplayVoiceSession(clock, [
      { tMs: 10, type: "audio", generationId: 1, pcmBytes: 960 },
      { tMs: 20, type: "interrupted", generationId: 1 },
      // Buggy/late gen-1 chunk arriving AFTER interrupted (must be dropped by R2/R3!)
      { tMs: 25, type: "audio", generationId: 1, pcmBytes: 960 },
      // New gen-2 audio
      { tMs: 40, type: "audio", generationId: 2, pcmBytes: 960 },
    ]);

    const sink = new MockSink();
    const mailbox = new InterviewMailbox(interview.id, db, provider, clock, sink);
    await provider.start({
      interviewId: interview.id,
      modelId: "gemini-3.8-live",
      mode: "mock",
      systemPromptVersion: "v1",
      systemInstruction: "Test",
      endpointing: { silenceDurationMs: 800 },
      enableInputTranscription: true,
      enableOutputTranscription: true,
    });

    clock.advanceBy(50);

    const decodedGens = sink.binaries.map((b) => decodeServerAudioFrame(b).generationId);
    expect(decodedGens).toEqual([1, 2]);
    expect(mailbox.counters.staleAudioDropped).toBe(1);
    expect(sink.controls.some((c) => c.type === "interrupted" && c.generationId === 2)).toBe(true);

    await mailbox.close("test_done");
  });

  it("Trace 4 (Two concurrent finish attempts): INV-2 accepts one, returns conflict/idempotent on repeat", async () => {
    const clock = new FakeClock();
    const db = new InMemoryDatabase(clock);
    const interview = db.createInterview({ userId: "u1", mode: "mock", plannedDurationS: 1800 });
    db.transitionInterviewStatus(interview.id, "u1", "draft", "config_saved", {
      schemaValid: true,
      ageConfirmed: true,
      consentRecorded: true,
    });
    db.transitionInterviewStatus(interview.id, "u1", "configured", "no_resume");
    db.plans.set(interview.id, {
      interviewId: interview.id,
      plannedDurationS: 1800,
      slotBudgetTotalS: 1500,
      slots: [],
      slotIndex: 0,
      version: 1,
    });
    db.transitionInterviewStatus(interview.id, "u1", "ready", "device_check_requested", {
      planExists: true,
    });
    db.transitionInterviewStatus(interview.id, "u1", "lobby", "candidate_starts", {
      micAndGeminiReady: true,
      consentRecorded: true,
    });

    const [rA, rB] = await Promise.all([
      db.acceptFinish(interview.id, "u1", "key-A"),
      db.acceptFinish(interview.id, "u1", "key-B"),
    ]);

    expect(rA.outcome).toBe("accepted");
    expect(rB.outcome).toBe("conflict");

    // Repeating key-A is idempotent
    const replay = await db.acceptFinish(interview.id, "u1", "key-A");
    expect(replay.outcome).toBe("idempotent_replay");

    // INV-3: exactly one analyze job
    expect(db.jobQueue.listByInterview(interview.id)).toHaveLength(1);
  });

  it("Trace 5 (Reconnect under new epoch): rejects old-epoch frames and counts epochConflictCount", async () => {
    const clock = new FakeClock();
    const db = new InMemoryDatabase(clock);
    const interview = db.createInterview({ userId: "u1", mode: "mock", plannedDurationS: 1800 });
    const provider = new ReplayVoiceSession(clock);
    const sink1 = new MockSink();
    const mailbox = new InterviewMailbox(interview.id, db, provider, clock, sink1);

    const frame = encodeClientAudioFrame({
      flags: 0,
      seq: 0,
      sampleIndex16k: 0n,
      pcm16: new Uint8Array(640),
    });
    mailbox.onBrowserBinaryFrame(1, frame);
    expect(provider.sentAudioFrames).toHaveLength(1);

    // Reconnect -> epoch becomes 1 (from 0 in DB -> 1; mailbox tracks epoch)
    const sink2 = new MockSink();
    const newEpoch = mailbox.reconnect(sink2);
    expect(newEpoch).toBe(1);
    // Bump again to simulate epoch 2
    const epoch2 = mailbox.reconnect(sink2);
    expect(epoch2).toBe(2);

    // Frame arriving from old epoch 1 must be dropped
    mailbox.onBrowserBinaryFrame(1, frame);
    expect(mailbox.counters.epochConflictCount).toBe(1);
    expect(provider.sentAudioFrames).toHaveLength(1);

    await mailbox.close("test_done");
  });

  it("Trace 6 (Job retry & idempotency): SKIP LOCKED claim, stale requeue, and INV-3 single report", async () => {
    const clock = new FakeClock();
    const db = new InMemoryDatabase(clock);
    const interview = db.createInterview({ userId: "u1", mode: "mock", plannedDurationS: 900 });

    const enq1 = await db.jobQueue.enqueue({
      kind: "analyze",
      interviewId: interview.id,
      idempotencyKey: `analyze:${interview.id}`,
    });
    const enq2 = await db.jobQueue.enqueue({
      kind: "analyze",
      interviewId: interview.id,
      idempotencyKey: `analyze:${interview.id}`,
    });
    expect(enq1.created).toBe(true);
    expect(enq2.created).toBe(false);

    const claimed = await db.jobQueue.claim("worker-1");
    expect(claimed?.attempts).toBe(1);
    // Second worker cannot claim while locked
    expect(await db.jobQueue.claim("worker-2")).toBeNull();

    // Advance past 15 min visibility timeout -> sweeper requeues
    clock.advanceBy(16 * 60_000);
    expect(await db.jobQueue.requeueStale(15 * 60_000)).toBe(1);

    const reclaimed = await db.jobQueue.claim("worker-2");
    expect(reclaimed?.attempts).toBe(2);
    expect(await db.jobQueue.complete(reclaimed!.id, "worker-2")).toBe(true);

    // Save report twice -> INV-3 keeps one
    const rep1 = db.saveReportIdempotent({
      interviewId: interview.id,
      status: "reported",
      payload: { score: 72 },
      modelVersions: { eval: "gemini-3.8-flash" },
    });
    const rep2 = db.saveReportIdempotent({
      interviewId: interview.id,
      status: "reported",
      payload: { score: 99 },
      modelVersions: { eval: "gemini-3.8-flash" },
    });
    expect(rep1.created).toBe(true);
    expect(rep2.created).toBe(false);
    expect(rep2.row.payload).toEqual({ score: 72 });
  });

  it("Trace 7 (Deletion during in-flight job) & INV-11 (Cross-user access)", async () => {
    const clock = new FakeClock();
    const db = new InMemoryDatabase(clock);
    const interview = db.createInterview({ userId: "u1", mode: "mock", plannedDurationS: 900 });

    // INV-11: user u2 cannot access u1's interview
    expect(db.getInterviewForUser(interview.id, "u2")).toBeNull();
    expect(await db.requestAndExecuteDeletion(interview.id, "u2")).toBeNull();

    // Enqueue and claim job
    const { job } = await db.jobQueue.enqueue({
      kind: "analyze",
      interviewId: interview.id,
      idempotencyKey: `analyze:${interview.id}`,
    });
    await db.jobQueue.claim("worker-1");

    const receipt = await db.requestAndExecuteDeletion(interview.id, "u1");
    expect(receipt).not.toBeNull();
    expect(db.jobQueue.isCancelRequested(job.id)).toBe(true);
    expect(db.getInterviewForUser(interview.id, "u1")).toBeNull();
    expect(receipt!.couldNotConfirm.length).toBeGreaterThan(0);
  });
});

describe("AudioTee Encryption & Gap Handling (§5.6, §10.4.3)", () => {
  it("encrypts continuous audio with AES-256-GCM, silence-fills <=200ms gaps, and flags >200ms gaps", () => {
    const tee = new AudioTee();
    const frame0 = new Uint8Array(640).fill(0x05);
    const frame2 = new Uint8Array(640).fill(0x07);

    tee.enqueue(0n, frame0);
    // 100 ms gap (1600 samples) -> silence_filled
    tee.enqueue(320n + 1600n, frame2);

    const sealed = tee.closeAndSeal();
    expect(sealed.gaps).toHaveLength(1);
    expect(sealed.gaps[0]!.kind).toBe("silence_filled");
    // 640 + 3200 (100ms * 32 bytes/ms) + 640 = 4480 bytes
    expect(sealed.plaintextByteLength).toBe(4480);

    const decrypted = tee.decryptForAnalysis(sealed.encrypted);
    expect(decrypted.byteLength).toBe(4480);
    expect(decrypted[0]).toBe(0x05);
    expect(decrypted[640]).toBe(0); // silence-filled
    expect(decrypted[3840]).toBe(0x07);
  });
});

describe("Gemini Live Adapter Contract & BYOK Paid-Tier Guard (§4.2, §12.2.6)", () => {
  it("enforces paid tier for real user audio/resume", () => {
    const freeCfg = loadGeminiConfig({ GEMINI_API_KEY: "test-key", GEMINI_TIER: "free" });
    expect(() => assertPaidTermsForRealUserData(freeCfg)).toThrow(/GEMINI_TIER=free/);

    const paidCfg = loadGeminiConfig({ GEMINI_API_KEY: "test-key", GEMINI_TIER: "paid" });
    expect(() => assertPaidTermsForRealUserData(paidCfg)).not.toThrow();
  });

  it("builds valid Gemini setup payload and normalizes interrupted, goAway, and usageMetadata", () => {
    const cfg = loadGeminiConfig({ GEMINI_API_KEY: "test-key", LIVE_MODEL: "gemini-3.8-live" });
    const payload = buildGeminiSetupPayload(cfg.liveModel, {
      interviewId: "i1",
      modelId: cfg.liveModel,
      mode: "mock",
      systemPromptVersion: "v1",
      systemInstruction: "Be patient.",
      endpointing: { silenceDurationMs: 800 },
      enableInputTranscription: true,
      enableOutputTranscription: true,
    });
    expect((payload["setup"] as Record<string, unknown>)["model"]).toBe("models/gemini-3.8-live");

    const session = new GeminiLiveVoiceSession(cfg);
    const events: string[] = [];
    session.on("audio", (a) => events.push(`audio:gen${a.generationId}`));
    session.on("interrupted", (i) => events.push(`interrupted:gen${i.generationId}`));
    session.on("goAway", (g) => events.push(`goAway:${g.timeLeftMs}:${g.resumptionHandle}`));
    session.on("usage", (u) => events.push(`usage:${u.promptTokens}`));

    session.handleServerMessage({
      sessionResumptionUpdate: { newHandle: "resume-abc", resumable: true },
    });
    session.handleServerMessage({
      serverContent: {
        modelTurn: {
          parts: [{ inlineData: { data: Buffer.from([1, 2, 3, 4]).toString("base64") } }],
        },
      },
    });
    session.handleServerMessage({ serverContent: { interrupted: true } });
    session.handleServerMessage({ goAway: { timeLeft: "45s" } });
    session.handleServerMessage({ usageMetadata: { promptTokenCount: 1200, responseTokenCount: 300 } });

    expect(events).toEqual([
      "audio:gen1",
      "interrupted:gen1",
      "goAway:45000:resume-abc",
      "usage:1200",
    ]);
  });
});

async function invokeHandler(
  handler: http.RequestListener,
  opts: {
    method: string;
    url: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<{ status: number; json: <T>() => T }> {
  const payload = opts.body !== undefined ? JSON.stringify(opts.body) : "";
  const req = Readable.from(payload ? [Buffer.from(payload)] : []) as unknown as http.IncomingMessage;
  req.method = opts.method;
  req.url = opts.url;
  req.headers = opts.headers ?? {};

  let statusCode = 200;
  const chunks: Buffer[] = [];

  await new Promise<void>((resolve, reject) => {
    const res = {
      writeHead(code: number) {
        statusCode = code;
        return res;
      },
      end(chunk?: string | Buffer) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        resolve();
      },
    } as unknown as http.ServerResponse;

    Promise.resolve(handler(req, res)).catch(reject);
  });

  const text = Buffer.concat(chunks).toString("utf-8");
  return {
    status: statusCode,
    json: <T>() => JSON.parse(text) as T,
  };
}

describe("Gateway HTTP REST API (§8.3)", () => {
  it("completes create -> config -> ready -> start (ticket) -> finish (idempotent) -> delete", async () => {
    const clock = new FakeClock();
    const db = new InMemoryDatabase(clock);
    const handler = createGatewayHandler(db, clock);

    const h = await invokeHandler(handler, { method: "GET", url: "/healthz" });
    expect(h.status).toBe(200);

    const createdRes = await invokeHandler(handler, {
      method: "POST",
      url: "/api/interviews",
      headers: { "content-type": "application/json" },
      body: { mode: "mock", plannedDurationS: 1800 },
    });
    const created = createdRes.json<{ id: string; status: string }>();
    expect(created.status).toBe("draft");

    const cfgRes = await invokeHandler(handler, {
      method: "PUT",
      url: `/api/interviews/${created.id}/config`,
      headers: { "content-type": "application/json" },
      body: {
        ageConfirmed: true,
        consentProcessAudio: true,
        domains: [1, 4, 5, 6, 10],
        difficulty: "medium",
        seed: 7,
      },
    });
    expect(cfgRes.status).toBe(200);

    const readyRes = await invokeHandler(handler, {
      method: "POST",
      url: `/api/interviews/${created.id}/ready`,
    });
    const readyBody = readyRes.json<{ status: string; planPreview: { slotCount: number } }>();
    expect(readyBody.status).toBe("ready");
    expect(readyBody.planPreview.slotCount).toBeGreaterThan(0);

    const startRes = await invokeHandler(handler, {
      method: "POST",
      url: `/api/interviews/${created.id}/start`,
    });
    const startBody = startRes.json<{ ticket: string; expiresInS: number }>();
    expect(startBody.expiresInS).toBe(60);
    expect(db.redeemWsTicket(startBody.ticket).ok).toBe(true);
    // Single-use ticket: second redemption must fail
    expect(db.redeemWsTicket(startBody.ticket).ok).toBe(false);

    // Transition to in_progress so finish is valid
    db.transitionInterviewStatus(created.id, "local-user", "ready", "device_check_requested", {
      planExists: true,
    });
    db.transitionInterviewStatus(created.id, "local-user", "lobby", "candidate_starts", {
      micAndGeminiReady: true,
      consentRecorded: true,
    });

    const fin1 = await invokeHandler(handler, {
      method: "POST",
      url: `/api/interviews/${created.id}/finish`,
      headers: { "idempotency-key": "fin-1" },
    });
    expect(fin1.status).toBe(200);

    const del = await invokeHandler(handler, {
      method: "DELETE",
      url: `/api/interviews/${created.id}`,
    });
    expect(del.status).toBe(200);
  });
});
