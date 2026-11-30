import type { RetentionFlag, TranscriptWordOffset } from "@ports/index";

/**
 * Deterministic Speech Metrics (A1–A9) & Report Validation (RV1–RV7)
 * (Handbook §7.8, §7.9.3).
 *
 * Principle: Code counts, models judge. Unavailable beats wrong.
 * Invariant INV-10: value === null if and only if confidence === "unavailable".
 */

export type ConfidenceLevel = "high" | "medium" | "low" | "unavailable";

export type SpeechSegment = {
  startMs: number;
  endMs: number;
};

export type MetricInputs = {
  transcriptVersion: number;
  transcriber: string;
  vadVersion: string;
  configHash: string;
  codeVersion: string;
};

export type MetricEvidenceRef =
  | { kind: "time_range"; startMs: number; endMs: number }
  | { kind: "token_ids"; ids: number[] };

export type CoreMetricRecord = {
  metricId: string;
  scope: "answer" | "interview";
  scopeId: string;
  value: number | null;
  unit: string;
  confidence: ConfidenceLevel;
  reasonCodes: string[];
  inputs: MetricInputs;
  evidence: MetricEvidenceRef[];
};

export const TIER1_HESITATIONS = new Set(["uh", "um", "er", "ah", "hmm", "uhh", "umm"]);
export const TIER2_DISCOURSE = new Set([
  "like",
  "you know",
  "i mean",
  "basically",
  "actually",
  "literally",
  "sort of",
  "kind of",
  "right",
  "okay",
  "so",
  "well",
]);
// India-aware dialect policy: regional / code-mixed tokens are NEVER counted as fillers
export const TIER3_REGIONAL_EXCLUDED = new Set(["matlab", "na", "yaar", "acha", "toh", "haan"]);

export type PauseTier = "articulatory" | "short" | "medium" | "long" | "extended";

export function classifyPauseTier(durationMs: number, straddleToleranceMs = 50): PauseTier {
  if (durationMs < 250 + straddleToleranceMs && durationMs < 250) return "articulatory";
  if (durationMs < 250) return "articulatory";
  if (durationMs <= 700 + straddleToleranceMs && durationMs < 700) return "short";
  if (durationMs <= 700) return "short";
  if (durationMs <= 2000) return "medium";
  if (durationMs <= 5000) return "long";
  return "extended";
}

function normalizeToken(text: string): string {
  return text.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9-]+$/g, "");
}

function isPartialFragment(text: string): boolean {
  return text.trim().endsWith("-");
}

/**
 * A9: Evidence coverage and transcript quality (gate metric).
 */
export function computeEvidenceCoverage(input: {
  scopeId: string;
  vadSegments: SpeechSegment[];
  words: TranscriptWordOffset[];
  evidenceGapMs: number;
  nonEnglishTokens?: number;
  inputs: MetricInputs;
}): {
  record: CoreMetricRecord;
  coverage: number;
  suspectRatio: number;
  nonEnglishRatio: number;
} {
  const vadSpeechMs = input.vadSegments.reduce((sum, s) => sum + Math.max(0, s.endMs - s.startMs), 0);

  if (vadSpeechMs <= 0 || input.words.length === 0) {
    return {
      coverage: 0,
      suspectRatio: 0,
      nonEnglishRatio: 0,
      record: {
        metricId: "A9",
        scope: "answer",
        scopeId: input.scopeId,
        value: input.words.length === 0 && vadSpeechMs > 0 ? 0 : null,
        unit: "ratio",
        confidence: input.words.length === 0 && vadSpeechMs > 0 ? "high" : "unavailable",
        reasonCodes: input.words.length === 0 ? ["NO_TRANSCRIPT_WORDS"] : ["NO_VAD_SPEECH"],
        inputs: input.inputs,
        evidence: [],
      },
    };
  }

  let verifiedSpeechMs = 0;
  let suspectCount = 0;
  let prevStart = -1;

  for (const w of input.words) {
    const dur = w.endMs - w.startMs;
    const nonMonotonic = w.startMs < prevStart;
    prevStart = w.startMs;

    // Overlap with any VAD segment
    let overlapMs = 0;
    for (const seg of input.vadSegments) {
      const ov = Math.min(w.endMs, seg.endMs) - Math.max(w.startMs, seg.startMs);
      if (ov > 0) overlapMs += ov;
    }

    const outsideRatio = dur > 0 ? 1 - overlapMs / dur : 1;
    if (outsideRatio > 0.5 || dur < 10 || dur > 2000 || nonMonotonic) {
      suspectCount++;
    }
    verifiedSpeechMs += overlapMs;
  }

  const coverage = Math.min(1, Math.max(0, verifiedSpeechMs / vadSpeechMs));
  const suspectRatio = suspectCount / input.words.length;
  const nonEnglishRatio = (input.nonEnglishTokens ?? 0) / input.words.length;

  return {
    coverage,
    suspectRatio,
    nonEnglishRatio,
    record: {
      metricId: "A9",
      scope: "answer",
      scopeId: input.scopeId,
      value: Number(coverage.toFixed(4)),
      unit: "ratio",
      confidence: "high",
      reasonCodes: input.evidenceGapMs > 0 ? ["EVIDENCE_GAP_PRESENT"] : [],
      inputs: input.inputs,
      evidence: [],
    },
  };
}

/**
 * A1: Answer duration, speaking time, and phonation ratio.
 */
export function computeAnswerDuration(input: {
  scopeId: string;
  startMs: number;
  endMs: number;
  vadSegments: SpeechSegment[];
  inputs: MetricInputs;
}): { answerMs: number; speakingMs: number; phonationRatio: number | null; record: CoreMetricRecord } {
  const answerMs = Math.max(0, input.endMs - input.startMs);
  const speakingMs = input.vadSegments.reduce((sum, s) => sum + Math.max(0, s.endMs - s.startMs), 0);

  if (answerMs <= 0) {
    return {
      answerMs: 0,
      speakingMs: 0,
      phonationRatio: null,
      record: {
        metricId: "A1",
        scope: "answer",
        scopeId: input.scopeId,
        value: null,
        unit: "ms",
        confidence: "unavailable",
        reasonCodes: ["EMPTY_ANSWER_WINDOW"],
        inputs: input.inputs,
        evidence: [],
      },
    };
  }

  const phonationRatio = Math.min(1, speakingMs / answerMs);
  return {
    answerMs,
    speakingMs,
    phonationRatio,
    record: {
      metricId: "A1",
      scope: "answer",
      scopeId: input.scopeId,
      value: speakingMs,
      unit: "ms",
      confidence: "high",
      reasonCodes: [],
      inputs: input.inputs,
      evidence: [{ kind: "time_range", startMs: input.startMs, endMs: input.endMs }],
    },
  };
}

/**
 * A2: Speech rate (overall and articulation WPM).
 * Uses lexical words (excludes Tier 1 fillers and partial-word fragments).
 */
export function computeSpeechRate(input: {
  scopeId: string;
  answerMs: number;
  speakingMs: number;
  words: TranscriptWordOffset[];
  coverage: number;
  inputs: MetricInputs;
}): { overallWpm: CoreMetricRecord; articulationWpm: CoreMetricRecord } {
  const spokenTokens = input.words.filter((w) => !isPartialFragment(w.text));
  const lexicalWords = spokenTokens.filter((w) => !TIER1_HESITATIONS.has(normalizeToken(w.text)));

  if (input.speakingMs < 10_000 || spokenTokens.length < 30 || input.coverage < 0.5) {
    const reasons: string[] = [];
    if (input.speakingMs < 10_000) reasons.push("ANSWER_TOO_SHORT_TIME");
    if (spokenTokens.length < 30) reasons.push("ANSWER_TOO_FEW_TOKENS");
    if (input.coverage < 0.5) reasons.push("COVERAGE_BELOW_0_5");

    const unavail = (metricId: string): CoreMetricRecord => ({
      metricId,
      scope: "answer",
      scopeId: input.scopeId,
      value: null,
      unit: "words_per_min",
      confidence: "unavailable",
      reasonCodes: reasons,
      inputs: input.inputs,
      evidence: [],
    });

    return { overallWpm: unavail("A2_overall"), articulationWpm: unavail("A2_articulation") };
  }

  const confidence: ConfidenceLevel =
    input.coverage >= 0.9 ? "high" : input.coverage >= 0.7 ? "medium" : "low";
  const reasonCodes = confidence === "high" ? [] : ["MODERATE_EVIDENCE_COVERAGE"];

  const overall = Number((lexicalWords.length / (input.answerMs / 60_000)).toFixed(1));
  const articulation = Number((lexicalWords.length / (input.speakingMs / 60_000)).toFixed(1));

  return {
    overallWpm: {
      metricId: "A2_overall",
      scope: "answer",
      scopeId: input.scopeId,
      value: overall,
      unit: "words_per_min",
      confidence,
      reasonCodes,
      inputs: input.inputs,
      evidence: [],
    },
    articulationWpm: {
      metricId: "A2_articulation",
      scope: "answer",
      scopeId: input.scopeId,
      value: articulation,
      unit: "words_per_min",
      confidence,
      reasonCodes,
      inputs: input.inputs,
      evidence: [],
    },
  };
}

/**
 * A4: Pause counts & durations by tier.
 */
export function computePauses(input: {
  scopeId: string;
  words: TranscriptWordOffset[];
  answerMs: number;
  inputs: MetricInputs;
}): {
  counts: Record<PauseTier, number>;
  durationsMs: Record<PauseTier, number>;
  extendedPauseShare: number;
  record: CoreMetricRecord;
} {
  const counts: Record<PauseTier, number> = {
    articulatory: 0,
    short: 0,
    medium: 0,
    long: 0,
    extended: 0,
  };
  const durationsMs: Record<PauseTier, number> = {
    articulatory: 0,
    short: 0,
    medium: 0,
    long: 0,
    extended: 0,
  };

  for (let i = 0; i < input.words.length - 1; i++) {
    const gap = input.words[i + 1]!.startMs - input.words[i]!.endMs;
    if (gap > 0) {
      const tier = classifyPauseTier(gap);
      counts[tier]++;
      durationsMs[tier] += gap;
    }
  }

  const extendedPauseShare = input.answerMs > 0 ? durationsMs.extended / input.answerMs : 0;

  return {
    counts,
    durationsMs,
    extendedPauseShare,
    record: {
      metricId: "A4",
      scope: "answer",
      scopeId: input.scopeId,
      value: Number(extendedPauseShare.toFixed(4)),
      unit: "ratio",
      confidence: input.words.length >= 2 ? "high" : "unavailable",
      reasonCodes: input.words.length >= 2 ? [] : ["INSUFFICIENT_WORDS_FOR_PAUSES"],
      inputs: input.inputs,
      evidence: [],
    },
  };
}

/**
 * A5: Filler words per 100 spoken tokens (respects India-aware T3 exclusion and transcriber retention).
 */
export function computeFillers(input: {
  scopeId: string;
  words: TranscriptWordOffset[];
  retainsFillers: RetentionFlag;
  coverage: number;
  validatedTier2Count?: number;
  inputs: MetricInputs;
}): CoreMetricRecord {
  const spokenTokens = input.words.filter((w) => !isPartialFragment(w.text));

  if (input.retainsFillers === "no") {
    return {
      metricId: "A5",
      scope: "answer",
      scopeId: input.scopeId,
      value: null,
      unit: "per_100_tokens",
      confidence: "unavailable",
      reasonCodes: ["TRANSCRIBER_DROPS_FILLERS"],
      inputs: input.inputs,
      evidence: [],
    };
  }

  if (spokenTokens.length < 30 || input.coverage < 0.5) {
    return {
      metricId: "A5",
      scope: "answer",
      scopeId: input.scopeId,
      value: null,
      unit: "per_100_tokens",
      confidence: "unavailable",
      reasonCodes:
        spokenTokens.length < 30 ? ["ANSWER_TOO_FEW_TOKENS"] : ["COVERAGE_BELOW_0_5"],
      inputs: input.inputs,
      evidence: [],
    };
  }

  let t1Count = 0;
  for (const tok of spokenTokens) {
    const norm = normalizeToken(tok.text);
    if (TIER3_REGIONAL_EXCLUDED.has(norm)) continue; // Never counted as fillers
    if (TIER1_HESITATIONS.has(norm)) t1Count++;
  }

  const totalFillers = t1Count + (input.validatedTier2Count ?? 0);
  const per100 = Number(((totalFillers / spokenTokens.length) * 100).toFixed(2));

  const confidence: ConfidenceLevel =
    input.retainsFillers === "verified" && input.coverage >= 0.9 ? "high" : "low";
  const reasonCodes =
    input.retainsFillers === "unverified" ? ["TRANSCRIBER_RETENTION_UNVERIFIED"] : [];

  return {
    metricId: "A5",
    scope: "answer",
    scopeId: input.scopeId,
    value: per100,
    unit: "per_100_tokens",
    confidence,
    reasonCodes,
    inputs: input.inputs,
    evidence: [],
  };
}

/* ------------------------------------------------------------------ */
/* Report Validation Rules RV1–RV7 (§7.9.3)                           */
/* ------------------------------------------------------------------ */

export type EvidenceLinkRecord = {
  id: string;
  interviewId: string;
  kind: "time_range" | "transcript_span" | "resume_span" | "rubric_point" | "metric";
  startMs?: number;
  endMs?: number;
  quote?: string;
  transcriptVersion: number;
};

export type ReportClaimRecord = {
  id: string;
  section: string;
  type: "observation" | "strength" | "improvement" | "metric_statement";
  template: string;
  evidenceIds: string[];
  practiceItem?: string;
};

const FORBIDDEN_PATTERNS: readonly RegExp[] = [
  /\b(nervous|anxious|anxiety|shy|timid|stutter|stuttering|disorder|clinical)\b/i,
  /\b(confident person|intelligent|unintelligent|weak engineer|bad engineer)\b/i,
  /\b(accent|pronunciation|mother tongue)\b/i,
  /\b(hire|do not hire|reject|strong hire|no hire)\b/i,
];

export type ReportValidationResult = {
  valid: boolean;
  failures: { rule: "RV1" | "RV2" | "RV3" | "RV4" | "RV5" | "RV6" | "RV7"; claimId?: string; detail: string }[];
};

export function validateReport(input: {
  interviewDurationMs: number;
  expectedTranscriptVersion: number;
  claims: ReportClaimRecord[];
  evidenceLinks: Map<string, EvidenceLinkRecord>;
  fullTranscriptText: string;
  allowedDrillIds: Set<string>;
  allowedLiteralNumbers: Set<number>;
  metrics: CoreMetricRecord[];
  printedUnavailableMetricIds: Set<string>;
  hasModelAndPromptVersions: boolean;
  hasEvidenceQualityBox: boolean;
}): ReportValidationResult {
  const failures: ReportValidationResult["failures"] = [];

  for (const claim of input.claims) {
    // RV1: At least one evidence link
    if (claim.evidenceIds.length === 0) {
      failures.push({ rule: "RV1", claimId: claim.id, detail: "Claim has zero evidence links" });
      continue;
    }

    // RV2: Every evidence link resolves
    for (const eid of claim.evidenceIds) {
      const link = input.evidenceLinks.get(eid);
      if (!link) {
        failures.push({ rule: "RV2", claimId: claim.id, detail: `Missing evidence link ${eid}` });
        continue;
      }
      if (link.transcriptVersion !== input.expectedTranscriptVersion) {
        failures.push({
          rule: "RV2",
          claimId: claim.id,
          detail: `Transcript version mismatch on ${eid}`,
        });
      }
      if (link.quote && !input.fullTranscriptText.includes(link.quote)) {
        failures.push({
          rule: "RV2",
          claimId: claim.id,
          detail: `Quoted text not found in transcript on ${eid}`,
        });
      }
      if (
        link.startMs !== undefined &&
        link.endMs !== undefined &&
        (link.startMs < 0 || link.endMs > input.interviewDurationMs || link.endMs < link.startMs)
      ) {
        failures.push({
          rule: "RV2",
          claimId: claim.id,
          detail: `Time range out of bounds on ${eid}`,
        });
      }
    }

    // RV3: No literal digits in claim text outside {{metric:...}} placeholders or allow-list
    const strippedPlaceholders = claim.template.replace(/\{\{metric:[^}]+\}\}/g, "");
    const digitMatches = strippedPlaceholders.match(/\b\d+(\.\d+)?\b/g) ?? [];
    for (const m of digitMatches) {
      if (!input.allowedLiteralNumbers.has(Number(m))) {
        failures.push({
          rule: "RV3",
          claimId: claim.id,
          detail: `Unbacked literal number "${m}" in claim template`,
        });
      }
    }

    // RV4: Forbidden-language scan
    for (const pat of FORBIDDEN_PATTERNS) {
      if (pat.test(claim.template)) {
        failures.push({
          rule: "RV4",
          claimId: claim.id,
          detail: `Forbidden language matched (${pat.source})`,
        });
      }
    }

    // RV5: Improvement claim must reference a valid Mode B drill
    if (claim.type === "improvement") {
      if (!claim.practiceItem || !input.allowedDrillIds.has(claim.practiceItem)) {
        failures.push({
          rule: "RV5",
          claimId: claim.id,
          detail: `Improvement claim missing valid practice_item`,
        });
      }
    }
  }

  // RV6: Every unavailable or low metric is printed with its reason code
  for (const m of input.metrics) {
    if (m.confidence === "unavailable" || m.confidence === "low") {
      if (!input.printedUnavailableMetricIds.has(m.metricId)) {
        failures.push({
          rule: "RV6",
          detail: `Low/unavailable metric ${m.metricId} missing reason disclosure`,
        });
      }
    }
  }

  // RV7: Report states model/prompt versions and evidence-quality box
  if (!input.hasModelAndPromptVersions || !input.hasEvidenceQualityBox) {
    failures.push({
      rule: "RV7",
      detail: "Report missing model/prompt versions or evidence-quality box",
    });
  }

  return {
    valid: failures.length === 0,
    failures,
  };
}
