import { describe, expect, it } from "vitest";
import {
  checkHintLeakage,
  transitionInProgress,
  transitionSessionLifecycle,
  type InProgressState,
} from "@core/state";
import { buildInterviewPlan } from "@core/planner";
import {
  computeAnswerDuration,
  computeEvidenceCoverage,
  computeFillers,
  computePauses,
  computeSpeechRate,
  validateReport,
  type EvidenceLinkRecord,
  type MetricInputs,
  type ReportClaimRecord,
} from "@core/metrics";
import { SEED_QUESTIONS } from "@db/seed-questions";
import type { TranscriptWordOffset } from "@ports/index";

const BASE_INPUTS: MetricInputs = {
  transcriptVersion: 1,
  transcriber: "gemini-3.5-transcribe",
  vadVersion: "silero-v5",
  configHash: "cfg-1",
  codeVersion: "0.1.0",
};

describe("State Machines & Teaching Loop Guards (INV-1, §7.5, TS-4)", () => {
  it("INV-1: rejects draft -> configured without 18+ and consent, accepts when guards pass", () => {
    const blocked = transitionSessionLifecycle("draft", "config_saved", {
      schemaValid: true,
      ageConfirmed: false,
      consentRecorded: true,
    });
    expect(blocked.ok).toBe(false);

    const allowed = transitionSessionLifecycle("draft", "config_saved", {
      schemaValid: true,
      ageConfirmed: true,
      consentRecorded: true,
    });
    expect(allowed).toEqual({ ok: true, next: "configured" });
  });

  it("INV-1: blocks illegal direct jumps (e.g. draft -> reported)", () => {
    const res = transitionSessionLifecycle("draft", "report_saved", { allClaimsResolved: true });
    expect(res.ok).toBe(false);
  });

  it("enforces Mode A (Mock) max 2 follow-ups per slot and transitions to next slot", () => {
    let st: InProgressState = {
      subState: "greeting",
      mode: "mock",
      slotIndex: 0,
      totalSlots: 3,
      followUpCountInSlot: 0,
      remainingSeconds: 600,
      askedClosingQuestion: false,
    };
    st = transitionInProgress(st, { type: "greeting_complete" }).state;
    expect(st.subState).toBe("questioning");

    // 1st & 2nd follow-up allowed
    st = transitionInProgress(st, { type: "answer_ended", needsFollowUp: true, slotFloorSeconds: 60 }).state;
    expect(st.subState).toBe("followup");
    expect(st.followUpCountInSlot).toBe(1);

    st = transitionInProgress(st, { type: "answer_ended", needsFollowUp: true, slotFloorSeconds: 60 }).state;
    expect(st.subState).toBe("followup");
    expect(st.followUpCountInSlot).toBe(2);

    // 3rd follow-up blocked by Mode A cap -> advances to slot 1
    st = transitionInProgress(st, { type: "answer_ended", needsFollowUp: true, slotFloorSeconds: 60 }).state;
    expect(st.subState).toBe("questioning");
    expect(st.slotIndex).toBe(1);
    expect(st.followUpCountInSlot).toBe(0);
  });

  it("TS-4: hint ladder blocks answer-bearing terms at levels 1 & 2, allows at most 1 at level 3", () => {
    const terms = ["address space", "shared", "synchronisation"];
    expect(checkHintLeakage(1, "Think about memory isolation.", terms).valid).toBe(true);
    expect(checkHintLeakage(1, "Processes have their own address space.", terms).valid).toBe(false);
    expect(checkHintLeakage(2, "Consider what is shared between them.", terms).valid).toBe(false);
    expect(checkHintLeakage(3, "Fill in: threads use ___ memory and need ___.", terms).valid).toBe(true);
    expect(
      checkHintLeakage(3, "Threads have shared memory and need synchronisation.", terms).valid,
    ).toBe(false);
  });
});

describe("Deterministic InterviewPlan Builder (Phase 2, TS-3)", () => {
  it("produces identical plans for identical seed and never repeats questions", () => {
    const cfg = {
      interviewId: "int-1",
      plannedDurationS: 1800 as const,
      domains: [1, 3, 4, 5, 6, 9, 10, 14],
      difficulty: "medium" as const,
      seed: 12345,
    };
    const p1 = buildInterviewPlan(cfg, SEED_QUESTIONS);
    const p2 = buildInterviewPlan(cfg, SEED_QUESTIONS);

    expect(p1.slots).toEqual(p2.slots);
    expect(p1.slots.length).toBeGreaterThanOrEqual(5);
    expect(p1.slotBudgetTotalS).toBeLessThanOrEqual(1800 * 0.85 + 60);

    const ids = new Set(p1.slots.map((s) => s.questionId));
    expect(ids.size).toBe(p1.slots.length);
  });
});

describe("Deterministic Speech Metrics A1–A9 & Report Validation RV1–RV7 (§7.8, §7.9.3)", () => {
  it("A2 T1 arithmetic fixture: 60 words in 30 s speaking + 12 s pauses -> overall 85.7, articulation 120", () => {
    // 60 words spanning 42,000 ms total answer, 30,000 ms speaking
    const words: TranscriptWordOffset[] = [];
    for (let i = 0; i < 60; i++) {
      const startMs = i * 500 + (i >= 30 ? 12_000 : 0);
      words.push({ text: `word${i}`, startMs, endMs: startMs + 400 });
    }
    const vadSegments = [
      { startMs: 0, endMs: 15_000 },
      { startMs: 27_000, endMs: 42_000 },
    ];
    const dur = computeAnswerDuration({
      scopeId: "ans-1",
      startMs: 0,
      endMs: 42_000,
      vadSegments,
      inputs: BASE_INPUTS,
    });
    expect(dur.answerMs).toBe(42_000);
    expect(dur.speakingMs).toBe(30_000);

    const rate = computeSpeechRate({
      scopeId: "ans-1",
      answerMs: dur.answerMs,
      speakingMs: dur.speakingMs,
      words,
      coverage: 0.95,
      inputs: BASE_INPUTS,
    });
    expect(rate.overallWpm.value).toBe(85.7);
    expect(rate.articulationWpm.value).toBe(120);
    expect(rate.overallWpm.confidence).toBe("high");
  });

  it("A5 T5 & India-aware dialect policy: unavailable when transcriber drops fillers, excludes T3 words", () => {
    const words: TranscriptWordOffset[] = Array.from({ length: 40 }, (_, i) => ({
      text: i === 0 ? "uh" : i === 1 ? "matlab" : i === 2 ? "yaar" : "code",
      startMs: i * 400,
      endMs: i * 400 + 300,
    }));

    const dropped = computeFillers({
      scopeId: "ans-2",
      words,
      retainsFillers: "no",
      coverage: 0.95,
      inputs: BASE_INPUTS,
    });
    expect(dropped.value).toBeNull();
    expect(dropped.confidence).toBe("unavailable");

    const verified = computeFillers({
      scopeId: "ans-2",
      words,
      retainsFillers: "verified",
      coverage: 0.95,
      inputs: BASE_INPUTS,
    });
    // Only "uh" is counted (1 / 40 * 100 = 2.5); "matlab" and "yaar" are excluded
    expect(verified.value).toBe(2.5);
    expect(verified.confidence).toBe("high");
  });

  it("A4 T3 shift invariance: shifting all timestamps by +5000 ms leaves pause counts unchanged", () => {
    const baseWords: TranscriptWordOffset[] = [
      { text: "one", startMs: 0, endMs: 300 },
      { text: "two", startMs: 800, endMs: 1100 }, // 500 ms -> short
      { text: "three", startMs: 4100, endMs: 4400 }, // 3000 ms -> long
    ];
    const shiftedWords = baseWords.map((w) => ({
      ...w,
      startMs: w.startMs + 5000,
      endMs: w.endMs + 5000,
    }));

    const p1 = computePauses({ scopeId: "a", words: baseWords, answerMs: 4400, inputs: BASE_INPUTS });
    const p2 = computePauses({
      scopeId: "a",
      words: shiftedWords,
      answerMs: 4400,
      inputs: BASE_INPUTS,
    });
    expect(p1.counts).toEqual(p2.counts);
  });

  it("A9 T4 degradation: adding noise-only VAD segments lowers coverage", () => {
    const words: TranscriptWordOffset[] = [{ text: "hello", startMs: 0, endMs: 1000 }];
    const clean = computeEvidenceCoverage({
      scopeId: "a",
      vadSegments: [{ startMs: 0, endMs: 1000 }],
      words,
      evidenceGapMs: 0,
      inputs: BASE_INPUTS,
    });
    const noisy = computeEvidenceCoverage({
      scopeId: "a",
      vadSegments: [
        { startMs: 0, endMs: 1000 },
        { startMs: 2000, endMs: 3000 }, // noise-only VAD
      ],
      words,
      evidenceGapMs: 0,
      inputs: BASE_INPUTS,
    });
    expect(noisy.coverage).toBeLessThan(clean.coverage);
  });

  it("RV1–RV7: catches missing evidence, unbacked numbers, forbidden words, and invalid drills", () => {
    const links = new Map<string, EvidenceLinkRecord>([
      [
        "ev-1",
        {
          id: "ev-1",
          interviewId: "int-1",
          kind: "transcript_span",
          quote: "a process has its own memory",
          startMs: 1000,
          endMs: 3000,
          transcriptVersion: 1,
        },
      ],
    ]);

    const badClaims: ReportClaimRecord[] = [
      { id: "c1", section: "strengths", type: "strength", template: "Good", evidenceIds: [] }, // RV1
      {
        id: "c2",
        section: "improvements",
        type: "improvement",
        template: "You sounded nervous and spoke 99 words.", // RV3 (99) + RV4 (nervous) + RV5 (no practiceItem)
        evidenceIds: ["ev-1"],
      },
    ];

    const res = validateReport({
      interviewDurationMs: 60_000,
      expectedTranscriptVersion: 1,
      claims: badClaims,
      evidenceLinks: links,
      fullTranscriptText: "a process has its own memory and threads share it",
      allowedDrillIds: new Set(["drill-1"]),
      allowedLiteralNumbers: new Set([]),
      metrics: [],
      printedUnavailableMetricIds: new Set(),
      hasModelAndPromptVersions: true,
      hasEvidenceQualityBox: true,
    });

    expect(res.valid).toBe(false);
    const rules = new Set(res.failures.map((f) => f.rule));
    expect(rules.has("RV1")).toBe(true);
    expect(rules.has("RV3")).toBe(true);
    expect(rules.has("RV4")).toBe(true);
    expect(rules.has("RV5")).toBe(true);
  });
});
