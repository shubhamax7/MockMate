/**
 * Hexagonal Architecture Ports (Handbook §8.1).
 *
 * Domain code in `packages/core` depends only on these interfaces.
 * Version A (local Mac) and Version B (cloud production) swap adapters
 * behind these ports without touching core audio, state, or metric logic.
 */

export type InterviewMode = "mock" | "coach";

export type VoiceEndpointingConfig = {
  silenceDurationMs: number;
  startOfSpeechSensitivity?: "low" | "default" | "high";
  endOfSpeechSensitivity?: "low" | "default" | "high";
  prefixPaddingMs?: number;
  manualActivityDetection?: boolean;
};

export type VoiceConfig = {
  interviewId: string;
  modelId: string;
  mode: InterviewMode;
  systemPromptVersion: string;
  systemInstruction: string;
  endpointing: VoiceEndpointingConfig;
  enableInputTranscription: boolean;
  enableOutputTranscription: boolean;
  wordTimestamps?: boolean;
  enableSessionResumption?: boolean;
  resumptionHandle?: string;
  enableContextCompression?: boolean;
};

export type Directive = {
  kind: "next_slot" | "follow_up" | "clarify" | "wrap_up" | "nudge" | "reconnect_resume";
  slotIndex?: number;
  questionPrompt?: string;
  followUpType?: string;
  instruction: string;
};

export type UsageRecord = {
  provider: string;
  model: string;
  promptTokens?: number;
  cachedTokens?: number;
  responseTokens?: number;
  thoughtTokens?: number;
  audioInputTokens?: number;
  audioOutputTokens?: number;
  textInputTokens?: number;
  textOutputTokens?: number;
};

export type ProviderError = {
  code: string;
  message: string;
  retryable: boolean;
  statusCode?: number;
};

export type VoiceSessionEventMap = {
  audio: { generationId: number; pcm24k: Uint8Array };
  transcript: { side: "in" | "out"; text: string; final: boolean; words?: TranscriptWordOffset[] };
  interrupted: { generationId: number };
  turnComplete: { generationId: number };
  generationComplete: { generationId: number };
  goAway: { timeLeftMs: number; resumptionHandle?: string };
  usage: UsageRecord;
  error: ProviderError;
};

export type TranscriptWordOffset = {
  text: string;
  startMs: number;
  endMs: number;
  confidence?: number;
};

export interface VoiceSession {
  start(cfg: VoiceConfig): Promise<void>;
  /** Must never block the caller on network I/O. */
  sendAudio(pcm16k20ms: Uint8Array): void;
  sendDirective(d: Directive): void;
  sendToolResponse?(callId: string, response: Record<string, unknown>): void;
  on<K extends keyof VoiceSessionEventMap>(
    event: K,
    cb: (payload: VoiceSessionEventMap[K]) => void,
  ): () => void;
  close(reason: string): Promise<void>;
}

/* ------------------------------------------------------------------ */
/* Speech Evidence Provider (Path B)                                   */
/* ------------------------------------------------------------------ */

export type AudioRef = {
  blobKey: string;
  sampleRateHz: 16000;
  durationMs: number;
  chunkOffsetsMs: number[];
};

export type RetentionFlag = "verified" | "unverified" | "no";

export type SpeechEvidence = {
  provider: string;
  model: string;
  modelVersion?: string;
  language: string;
  chunkOffsetsMs: number[];
  retention: {
    fillers: RetentionFlag;
    repeats: RetentionFlag;
  };
  words: TranscriptWordOffset[];
  warnings: string[];
};

export interface SpeechEvidenceProvider {
  transcribe(
    audio: AudioRef,
    opts: { language: string; verbatim: boolean },
  ): Promise<SpeechEvidence>;
}

/* ------------------------------------------------------------------ */
/* Evaluator Port (C1–C7, B1–B3)                                       */
/* ------------------------------------------------------------------ */

export type RubricPointEvaluation = {
  pointId: string;
  status: "covered" | "partial" | "missing";
  quote: string | null;
};

export type EvaluatorOutput = {
  questionId: string;
  dimension: "C1" | "C2" | "C3" | "C4" | "C5" | "C6" | "C7";
  score: number | null; // 1..5 or null if unverifiable
  points: RubricPointEvaluation[];
  rationale: string;
  uncertainty: "low" | "medium" | "high";
};

export type GrammarCandidate = {
  quote: string;
  tokenStart: number;
  tokenEnd: number;
  category:
    | "subject_verb_agreement"
    | "tense_consistency"
    | "verb_form"
    | "word_order"
    | "preposition"
    | "plural_countability"
    | "wrong_word"
    | "incomplete_sentence"
    | "variety_feature";
  severity: "none" | "minor" | "moderate" | "major";
  suggestion: string;
  explanation: string;
  meaningPreserved: boolean;
  possibleTranscriptionError: boolean;
};

export interface Evaluator {
  evaluateAnswer(input: {
    questionId: string;
    questionPrompt: string;
    dimension: EvaluatorOutput["dimension"];
    answerTranscript: string;
    expectedPoints: { id: string; text: string; weight: number }[];
    rubricAnchors: Record<number, string>;
  }): Promise<EvaluatorOutput>;

  checkGrammar(input: {
    answerTranscript: string;
    language: string;
  }): Promise<GrammarCandidate[]>;

  checkSameClaim(original: string, rewrite: string): Promise<boolean>;
}

/* ------------------------------------------------------------------ */
/* BlobStore, JobQueue, Clock, Auth                                    */
/* ------------------------------------------------------------------ */

export interface BlobStore {
  put(key: string, data: Uint8Array, contentType?: string): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<boolean>;
  exists(key: string): Promise<boolean>;
  getSignedUrl?(key: string, expiresInSeconds: number): Promise<string>;
}

export type JobKind = "parse_resume" | "analyze" | "report" | "delete";
export type JobStatus = "queued" | "running" | "succeeded" | "failed" | "dead";

export type JobRecord = {
  id: string;
  kind: JobKind;
  interviewId: string | null;
  payload: Record<string, unknown>;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  runAfter: Date;
  lockedBy: string | null;
  lockedAt: Date | null;
  idempotencyKey: string;
  lastError: string | null;
  cancelRequested: boolean;
};

export interface JobQueue {
  enqueue(input: {
    kind: JobKind;
    interviewId: string | null;
    payload?: Record<string, unknown>;
    idempotencyKey: string;
    maxAttempts?: number;
  }): Promise<{ job: JobRecord; created: boolean }>;

  claim(workerId: string): Promise<JobRecord | null>;
  heartbeat(jobId: string, workerId: string): Promise<boolean>;
  complete(jobId: string, workerId: string): Promise<boolean>;
  fail(jobId: string, workerId: string, error: string, retryDelayMs?: number): Promise<void>;
  requeueStale(visibilityTimeoutMs: number): Promise<number>;
  requestCancel(interviewId: string): Promise<number>;
}

export interface Clock {
  /** Wall clock epoch ms. */
  nowMs(): number;
  /** Monotonic high-resolution ms for latency & ordering. */
  monotonicMs(): number;
  setTimeout(fn: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export type AuthIdentity = {
  userId: string;
  authSubject: string;
  role: "user" | "admin";
};

export interface AuthProvider {
  getIdentityFromRequest(headers: Record<string, string | undefined>): Promise<AuthIdentity | null>;
}
