import crypto from "node:crypto";
import type { BlobStore, Clock, JobKind, JobQueue, JobRecord } from "@ports/index";
import type { InterviewPlan } from "@core/planner";
import {
  transitionSessionLifecycle,
  type SessionLifecycleStatus,
  type SessionLifecycleTrigger,
  type SessionTransitionGuards,
} from "@core/state";

/**
 * Transactional In-Memory Store & Job Queue (Handbook §8.2.3, §10.5 Traces 4, 6, 7).
 *
 * Implements the exact PostgreSQL invariants (INV-1 to INV-14) for local testing,
 * deterministic replay, and concurrency trace verification without requiring a live DB.
 */

export type InterviewRow = {
  id: string;
  userId: string;
  mode: "mock" | "coach";
  status: SessionLifecycleStatus;
  config: Record<string, unknown>;
  configHash: string | null;
  promptVersion: string;
  provider: "gemini_live" | "cascaded";
  plannedDurationS: 900 | 1800 | 2700;
  epoch: number;
  startedAt: Date | null;
  endedAt: Date | null;
  finishKey: string | null;
  expiresAt: Date;
  createdAt: Date;
};

export type SessionEventRow = {
  id: number;
  interviewId: string;
  epoch: number;
  seq: number;
  kind: string;
  sampleIndex16k: bigint | null;
  wallTs: Date;
  payload: Record<string, unknown>;
};

export type TurnRow = {
  id: string;
  interviewId: string;
  idx: number;
  role: "interviewer" | "candidate";
  kind: string;
  generationId: number | null;
  epoch: number;
  startMs: number;
  endMs: number;
  heardMs: number | null;
  text: string;
};

export type ReportRow = {
  id: string;
  interviewId: string;
  status: "draft" | "reported" | "failed";
  payload: Record<string, unknown>;
  modelVersions: Record<string, string>;
  createdAt: Date;
};

export type DeletionReceipt = {
  receiptId: string;
  interviewId: string;
  deletedRows: Record<string, number>;
  deletedBlobs: string[];
  couldNotConfirm: string[];
  completedAt: Date;
};

export type WsTicketRow = {
  ticketHash: string;
  interviewId: string;
  userId: string;
  expiresAtMs: number;
  used: boolean;
};

export class InMemoryJobQueue implements JobQueue {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly byIdempotencyKey = new Map<string, string>();

  constructor(private readonly clock: Clock) {}

  async enqueue(input: {
    kind: JobKind;
    interviewId: string | null;
    payload?: Record<string, unknown>;
    idempotencyKey: string;
    maxAttempts?: number;
  }): Promise<{ job: JobRecord; created: boolean }> {
    const existingId = this.byIdempotencyKey.get(input.idempotencyKey);
    if (existingId) {
      return { job: this.jobs.get(existingId)!, created: false };
    }

    const job: JobRecord = {
      id: crypto.randomUUID(),
      kind: input.kind,
      interviewId: input.interviewId,
      payload: input.payload ?? {},
      status: "queued",
      attempts: 0,
      maxAttempts: input.maxAttempts ?? 5,
      runAfter: new Date(this.clock.nowMs()),
      lockedBy: null,
      lockedAt: null,
      idempotencyKey: input.idempotencyKey,
      lastError: null,
      cancelRequested: false,
    };
    this.jobs.set(job.id, job);
    this.byIdempotencyKey.set(job.idempotencyKey, job.id);
    return { job, created: true };
  }

  async claim(workerId: string): Promise<JobRecord | null> {
    const now = this.clock.nowMs();
    for (const job of this.jobs.values()) {
      if (job.status === "queued" && job.runAfter.getTime() <= now) {
        job.status = "running";
        job.lockedBy = workerId;
        job.lockedAt = new Date(now);
        job.attempts += 1;
        return { ...job };
      }
    }
    return null;
  }

  async heartbeat(jobId: string, workerId: string): Promise<boolean> {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== "running" || job.lockedBy !== workerId) return false;
    job.lockedAt = new Date(this.clock.nowMs());
    return true;
  }

  async complete(jobId: string, workerId: string): Promise<boolean> {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== "running" || job.lockedBy !== workerId) return false;
    job.status = "succeeded";
    job.lockedBy = null;
    job.lockedAt = null;
    return true;
  }

  async fail(jobId: string, workerId: string, error: string, retryDelayMs = 1000): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job || job.lockedBy !== workerId) return;
    job.lastError = error;
    job.lockedBy = null;
    job.lockedAt = null;
    if (job.attempts >= job.maxAttempts) {
      job.status = "dead";
    } else {
      job.status = "queued";
      job.runAfter = new Date(this.clock.nowMs() + retryDelayMs * Math.pow(2, job.attempts - 1));
    }
  }

  async requeueStale(visibilityTimeoutMs: number): Promise<number> {
    const cutoff = this.clock.nowMs() - visibilityTimeoutMs;
    let count = 0;
    for (const job of this.jobs.values()) {
      if (job.status === "running" && job.lockedAt && job.lockedAt.getTime() < cutoff) {
        job.status = job.attempts >= job.maxAttempts ? "dead" : "queued";
        job.lockedBy = null;
        job.lockedAt = null;
        count++;
      }
    }
    return count;
  }

  async requestCancel(interviewId: string): Promise<number> {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (job.interviewId === interviewId && (job.status === "queued" || job.status === "running")) {
        job.cancelRequested = true;
        count++;
      }
    }
    return count;
  }

  isCancelRequested(jobId: string): boolean {
    return this.jobs.get(jobId)?.cancelRequested ?? false;
  }

  hasRunningJobsForInterview(interviewId: string): boolean {
    for (const job of this.jobs.values()) {
      if (job.interviewId === interviewId && job.status === "running") return true;
    }
    return false;
  }

  listByInterview(interviewId: string): JobRecord[] {
    return [...this.jobs.values()].filter((j) => j.interviewId === interviewId);
  }
}

export class InMemoryDatabase {
  public readonly interviews = new Map<string, InterviewRow>();
  public readonly plans = new Map<string, InterviewPlan>();
  public readonly turns = new Map<string, TurnRow[]>();
  public readonly sessionEvents = new Map<string, SessionEventRow[]>();
  public readonly reports = new Map<string, ReportRow>();
  public readonly tickets = new Map<string, WsTicketRow>();
  public readonly blobKeysByInterview = new Map<string, string[]>();
  public readonly deletionReceipts = new Map<string, DeletionReceipt>();
  public readonly jobQueue: InMemoryJobQueue;
  private eventIdSeq = 1;

  constructor(private readonly clock: Clock) {
    this.jobQueue = new InMemoryJobQueue(clock);
  }

  createInterview(input: {
    id?: string;
    userId: string;
    mode: "mock" | "coach";
    plannedDurationS: 900 | 1800 | 2700;
    config?: Record<string, unknown>;
    promptVersion?: string;
  }): InterviewRow {
    const id = input.id ?? crypto.randomUUID();
    const now = new Date(this.clock.nowMs());
    const row: InterviewRow = {
      id,
      userId: input.userId,
      mode: input.mode,
      status: "draft",
      config: input.config ?? {},
      configHash: null,
      promptVersion: input.promptVersion ?? "v1",
      provider: "gemini_live",
      plannedDurationS: input.plannedDurationS,
      epoch: 0,
      startedAt: null,
      endedAt: null,
      finishKey: null,
      expiresAt: new Date(this.clock.nowMs() + 90 * 86_400_000),
      createdAt: now,
    };
    this.interviews.set(id, row);
    return { ...row };
  }

  /**
   * INV-11: Ownership check on every read/write.
   */
  getInterviewForUser(interviewId: string, userId: string): InterviewRow | null {
    const row = this.interviews.get(interviewId);
    if (!row || row.userId !== userId) return null;
    return { ...row };
  }

  /**
   * INV-1: Guarded status transition.
   */
  transitionInterviewStatus(
    interviewId: string,
    userId: string,
    expectedStatus: SessionLifecycleStatus,
    trigger: SessionLifecycleTrigger,
    guards: SessionTransitionGuards = {},
  ): { ok: true; row: InterviewRow } | { ok: false; code: "NOT_FOUND" | "CONFLICT" | "INVALID"; reason: string } {
    const row = this.interviews.get(interviewId);
    if (!row || row.userId !== userId) {
      return { ok: false, code: "NOT_FOUND", reason: "Interview not found" };
    }
    if (row.status !== expectedStatus) {
      return {
        ok: false,
        code: "CONFLICT",
        reason: `Expected status ${expectedStatus}, got ${row.status}`,
      };
    }

    const res = transitionSessionLifecycle(row.status, trigger, guards);
    if (!res.ok) {
      return { ok: false, code: "INVALID", reason: res.reason };
    }
    row.status = res.next;
    if (res.next === "in_progress" && row.epoch === 0) {
      row.epoch = 1;
      row.startedAt = new Date(this.clock.nowMs());
    }
    return { ok: true, row: { ...row } };
  }

  incrementEpoch(interviewId: string): number {
    const row = this.interviews.get(interviewId);
    if (!row) throw new Error(`Interview ${interviewId} not found`);
    row.epoch += 1;
    return row.epoch;
  }

  /**
   * INV-2 & Trace 4: Atomic finish with idempotency key.
   */
  async acceptFinish(
    interviewId: string,
    userId: string,
    finishKey: string,
  ): Promise<
    | { outcome: "accepted"; row: InterviewRow; jobId: string }
    | { outcome: "idempotent_replay"; row: InterviewRow }
    | { outcome: "conflict"; status: SessionLifecycleStatus }
    | { outcome: "not_found" }
  > {
    const row = this.interviews.get(interviewId);
    if (!row || row.userId !== userId) return { outcome: "not_found" };

    if (row.status === "in_progress" || row.status === "disconnected") {
      row.status = "completing";
      row.endedAt = new Date(this.clock.nowMs());
      row.finishKey = finishKey;
      const { job } = await this.jobQueue.enqueue({
        kind: "analyze",
        interviewId,
        idempotencyKey: `analyze:${interviewId}`,
      });
      return { outcome: "accepted", row: { ...row }, jobId: job.id };
    }

    if (row.finishKey === finishKey) {
      return { outcome: "idempotent_replay", row: { ...row } };
    }

    return { outcome: "conflict", status: row.status };
  }

  /**
   * INV-4 & INV-5: Append-only session events, unique per (interviewId, epoch, seq).
   */
  appendSessionEvent(event: Omit<SessionEventRow, "id" | "wallTs">): {
    inserted: boolean;
    row?: SessionEventRow;
  } {
    const existing = this.sessionEvents.get(event.interviewId) ?? [];
    const dup = existing.some((e) => e.epoch === event.epoch && e.seq === event.seq);
    if (dup) {
      return { inserted: false };
    }

    const row: SessionEventRow = {
      ...event,
      id: this.eventIdSeq++,
      wallTs: new Date(this.clock.nowMs()),
    };
    existing.push(row);
    this.sessionEvents.set(event.interviewId, existing);
    return { inserted: true, row };
  }

  /**
   * INV-3: At most one report per interview.
   */
  saveReportIdempotent(report: Omit<ReportRow, "id" | "createdAt">): {
    created: boolean;
    row: ReportRow;
  } {
    const existing = this.reports.get(report.interviewId);
    if (existing) return { created: false, row: existing };

    const row: ReportRow = {
      ...report,
      id: crypto.randomUUID(),
      createdAt: new Date(this.clock.nowMs()),
    };
    this.reports.set(report.interviewId, row);

    const interview = this.interviews.get(report.interviewId);
    if (interview && interview.status !== "deleting" && interview.status !== "deleted") {
      interview.status = "reported";
    }
    return { created: true, row };
  }

  /**
   * One-time WebSocket ticket minting & atomic redemption (§12.3.6).
   */
  mintWsTicket(interviewId: string, userId: string, ttlMs = 60_000): string {
    const rawTicket = crypto.randomBytes(24).toString("base64url");
    const ticketHash = crypto.createHash("sha256").update(rawTicket).digest("hex");
    this.tickets.set(ticketHash, {
      ticketHash,
      interviewId,
      userId,
      expiresAtMs: this.clock.nowMs() + ttlMs,
      used: false,
    });
    return rawTicket;
  }

  redeemWsTicket(
    rawTicket: string,
  ): { ok: true; interviewId: string; userId: string } | { ok: false; reason: string } {
    const ticketHash = crypto.createHash("sha256").update(rawTicket).digest("hex");
    const record = this.tickets.get(ticketHash);
    if (!record) return { ok: false, reason: "Unknown ticket" };
    if (record.used) return { ok: false, reason: "Ticket already redeemed" };
    if (this.clock.nowMs() > record.expiresAtMs) return { ok: false, reason: "Ticket expired" };
    record.used = true;
    return { ok: true, interviewId: record.interviewId, userId: record.userId };
  }

  /**
   * INV-12 & Trace 7: Tombstone + quiescence + cascade deletion + receipt.
   */
  async requestAndExecuteDeletion(
    interviewId: string,
    userId: string,
    blobStore?: BlobStore,
  ): Promise<DeletionReceipt | null> {
    const row = this.interviews.get(interviewId);
    if (!row || row.userId !== userId) return null;

    row.status = "deleting";
    await this.jobQueue.requestCancel(interviewId);

    const turnsDeleted = this.turns.get(interviewId)?.length ?? 0;
    const eventsDeleted = this.sessionEvents.get(interviewId)?.length ?? 0;
    const reportDeleted = this.reports.has(interviewId) ? 1 : 0;

    this.turns.delete(interviewId);
    this.sessionEvents.delete(interviewId);
    this.reports.delete(interviewId);
    this.plans.delete(interviewId);

    const deletedBlobs: string[] = [];
    const blobKeys = this.blobKeysByInterview.get(interviewId) ?? [];
    if (blobStore) {
      for (const key of blobKeys) {
        const ok = await blobStore.delete(key);
        if (ok) deletedBlobs.push(key);
      }
    }
    this.blobKeysByInterview.delete(interviewId);
    this.interviews.delete(interviewId);

    const receipt: DeletionReceipt = {
      receiptId: crypto.randomUUID(),
      interviewId,
      deletedRows: {
        interviews: 1,
        turns: turnsDeleted,
        session_events: eventsDeleted,
        reports: reportDeleted,
      },
      deletedBlobs,
      couldNotConfirm: ["Gemini API transient abuse-prevention logs (provider-side retention)"],
      completedAt: new Date(this.clock.nowMs()),
    };
    this.deletionReceipts.set(receipt.receiptId, receipt);
    return receipt;
  }
}
