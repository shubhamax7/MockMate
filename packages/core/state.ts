/**
 * Pure Table-Driven Finite State Machines (Handbook §6.10–6.12, §7.5, §7.10).
 *
 * Principle: The server owns the state. The model may propose; only the controller
 * commits a transition after evaluating the guard.
 */

export type SessionLifecycleStatus =
  | "draft"
  | "configured"
  | "resume_processing"
  | "ready"
  | "lobby"
  | "in_progress"
  | "disconnected"
  | "completing"
  | "analyzing"
  | "reported"
  | "analysis_failed"
  | "abandoned"
  | "deleting"
  | "deleted";

export type SessionLifecycleTrigger =
  | "config_saved"
  | "resume_uploaded"
  | "profile_valid"
  | "parse_failed"
  | "no_resume"
  | "device_check_requested"
  | "candidate_starts"
  | "socket_lost"
  | "reconnect"
  | "grace_expired"
  | "finish"
  | "job_queued"
  | "report_saved"
  | "retries_exhausted"
  | "manual_retry"
  | "delete_requested"
  | "deletion_completed";

export type SessionTransitionGuards = {
  schemaValid?: boolean;
  ageConfirmed?: boolean;
  consentRecorded?: boolean;
  fileValidAndQuotaAvailable?: boolean;
  profileValidated?: boolean;
  retriesExhausted?: boolean;
  planExists?: boolean;
  micAndGeminiReady?: boolean;
  sameUserWithinGrace?: boolean;
  idempotencyKeyUnused?: boolean;
  jobRowExists?: boolean;
  allClaimsResolved?: boolean;
  attemptCountAtLimit?: boolean;
  authorizedDelete?: boolean;
};

type TransitionEdge = {
  from: SessionLifecycleStatus;
  to: SessionLifecycleStatus;
  trigger: SessionLifecycleTrigger;
  guard: (g: SessionTransitionGuards) => { ok: boolean; reason?: string };
};

const SESSION_EDGES: readonly TransitionEdge[] = [
  {
    from: "draft",
    to: "configured",
    trigger: "config_saved",
    guard: (g) =>
      g.schemaValid && g.ageConfirmed && g.consentRecorded
        ? { ok: true }
        : { ok: false, reason: "Requires valid schema, 18+ confirmation, and consent" },
  },
  {
    from: "configured",
    to: "resume_processing",
    trigger: "resume_uploaded",
    guard: (g) =>
      g.fileValidAndQuotaAvailable
        ? { ok: true }
        : { ok: false, reason: "Resume file validation or quota check failed" },
  },
  {
    from: "resume_processing",
    to: "ready",
    trigger: "profile_valid",
    guard: (g) =>
      g.profileValidated
        ? { ok: true }
        : { ok: false, reason: "Resume profile failed span verification" },
  },
  {
    from: "resume_processing",
    to: "configured",
    trigger: "parse_failed",
    guard: (g) =>
      g.retriesExhausted
        ? { ok: true }
        : { ok: false, reason: "Parse retries not yet exhausted" },
  },
  {
    from: "configured",
    to: "ready",
    trigger: "no_resume",
    guard: () => ({ ok: true }),
  },
  {
    from: "ready",
    to: "lobby",
    trigger: "device_check_requested",
    guard: (g) =>
      g.planExists ? { ok: true } : { ok: false, reason: "Interview plan must exist" },
  },
  {
    from: "lobby",
    to: "in_progress",
    trigger: "candidate_starts",
    guard: (g) =>
      g.micAndGeminiReady && g.consentRecorded
        ? { ok: true }
        : { ok: false, reason: "Mic, consent, and Gemini session must be ready" },
  },
  {
    from: "in_progress",
    to: "disconnected",
    trigger: "socket_lost",
    guard: () => ({ ok: true }),
  },
  {
    from: "disconnected",
    to: "in_progress",
    trigger: "reconnect",
    guard: (g) =>
      g.sameUserWithinGrace
        ? { ok: true }
        : { ok: false, reason: "Reconnect rejected: user mismatch or grace expired" },
  },
  {
    from: "disconnected",
    to: "abandoned",
    trigger: "grace_expired",
    guard: () => ({ ok: true }),
  },
  {
    from: "in_progress",
    to: "completing",
    trigger: "finish",
    guard: (g) =>
      g.idempotencyKeyUnused
        ? { ok: true }
        : { ok: false, reason: "Finish idempotency key already used" },
  },
  {
    from: "disconnected",
    to: "completing",
    trigger: "finish",
    guard: (g) =>
      g.idempotencyKeyUnused
        ? { ok: true }
        : { ok: false, reason: "Finish idempotency key already used" },
  },
  {
    from: "completing",
    to: "analyzing",
    trigger: "job_queued",
    guard: (g) =>
      g.jobRowExists ? { ok: true } : { ok: false, reason: "Analysis job row missing" },
  },
  {
    from: "analyzing",
    to: "reported",
    trigger: "report_saved",
    guard: (g) =>
      g.allClaimsResolved
        ? { ok: true }
        : { ok: false, reason: "Report claims failed RV1–RV7 validation" },
  },
  {
    from: "analyzing",
    to: "analysis_failed",
    trigger: "retries_exhausted",
    guard: (g) =>
      g.attemptCountAtLimit
        ? { ok: true }
        : { ok: false, reason: "Analysis attempts below limit" },
  },
  {
    from: "analysis_failed",
    to: "analyzing",
    trigger: "manual_retry",
    guard: () => ({ ok: true }),
  },
  {
    from: "analyzing",
    to: "deleting",
    trigger: "delete_requested",
    guard: (g) =>
      g.authorizedDelete ? { ok: true } : { ok: false, reason: "Delete not authorized" },
  },
  {
    from: "reported",
    to: "deleting",
    trigger: "delete_requested",
    guard: (g) =>
      g.authorizedDelete ? { ok: true } : { ok: false, reason: "Delete not authorized" },
  },
  {
    from: "abandoned",
    to: "deleting",
    trigger: "delete_requested",
    guard: (g) =>
      g.authorizedDelete ? { ok: true } : { ok: false, reason: "Delete not authorized" },
  },
  {
    from: "deleting",
    to: "deleted",
    trigger: "deletion_completed",
    guard: () => ({ ok: true }),
  },
];

export function transitionSessionLifecycle(
  current: SessionLifecycleStatus,
  trigger: SessionLifecycleTrigger,
  guards: SessionTransitionGuards = {},
): { ok: true; next: SessionLifecycleStatus } | { ok: false; reason: string } {
  const edge = SESSION_EDGES.find((e) => e.from === current && e.trigger === trigger);
  if (!edge) {
    return {
      ok: false,
      reason: `Illegal lifecycle transition: ${current} + ${trigger}`,
    };
  }
  const guardResult = edge.guard(guards);
  if (!guardResult.ok) {
    return {
      ok: false,
      reason: guardResult.reason ?? `Guard rejected ${current} -> ${edge.to}`,
    };
  }
  return { ok: true, next: edge.to };
}

/* ------------------------------------------------------------------ */
/* InProgress Sub-State Machine (§6.10c, §7.5)                        */
/* ------------------------------------------------------------------ */

export type InProgressSubState = "greeting" | "questioning" | "followup" | "wrapup" | "ended";

export type InProgressState = {
  subState: InProgressSubState;
  mode: "mock" | "coach";
  slotIndex: number;
  totalSlots: number;
  followUpCountInSlot: number;
  remainingSeconds: number;
  askedClosingQuestion: boolean;
};

export type InProgressEvent =
  | { type: "greeting_complete" }
  | { type: "answer_ended"; needsFollowUp: boolean; followUpReason?: string; slotFloorSeconds: number }
  | { type: "followup_answered" }
  | { type: "advance_slot" }
  | { type: "time_low" }
  | { type: "closing_complete" };

export function maxFollowUpsForMode(mode: "mock" | "coach"): number {
  return mode === "mock" ? 2 : 3;
}

export function wrapUpThresholdSeconds(plannedDurationSeconds: number): number {
  return plannedDurationSeconds <= 900 ? 90 : 180;
}

export function transitionInProgress(
  state: InProgressState,
  event: InProgressEvent,
): { state: InProgressState; transitioned: boolean; reason?: string } {
  switch (state.subState) {
    case "greeting":
      if (event.type === "greeting_complete" && state.totalSlots > 0) {
        return {
          transitioned: true,
          state: { ...state, subState: "questioning", slotIndex: 0, followUpCountInSlot: 0 },
        };
      }
      return { state, transitioned: false, reason: "Waiting for greeting completion" };

    case "questioning":
      if (event.type === "time_low") {
        return { transitioned: true, state: { ...state, subState: "wrapup" } };
      }
      if (event.type === "answer_ended") {
        const limit = maxFollowUpsForMode(state.mode);
        if (
          event.needsFollowUp &&
          state.followUpCountInSlot < limit &&
          state.remainingSeconds > event.slotFloorSeconds
        ) {
          return {
            transitioned: true,
            state: {
              ...state,
              subState: "followup",
              followUpCountInSlot: state.followUpCountInSlot + 1,
            },
          };
        }
        // Advance to next slot or wrapup
        if (state.slotIndex + 1 < state.totalSlots) {
          return {
            transitioned: true,
            state: {
              ...state,
              subState: "questioning",
              slotIndex: state.slotIndex + 1,
              followUpCountInSlot: 0,
            },
          };
        }
        return { transitioned: true, state: { ...state, subState: "wrapup" } };
      }
      if (event.type === "advance_slot") {
        if (state.slotIndex + 1 < state.totalSlots) {
          return {
            transitioned: true,
            state: {
              ...state,
              subState: "questioning",
              slotIndex: state.slotIndex + 1,
              followUpCountInSlot: 0,
            },
          };
        }
        return { transitioned: true, state: { ...state, subState: "wrapup" } };
      }
      return { state, transitioned: false };

    case "followup":
      if (event.type === "time_low") {
        return { transitioned: true, state: { ...state, subState: "wrapup" } };
      }
      if (event.type === "followup_answered" || event.type === "answer_ended") {
        const limit = maxFollowUpsForMode(state.mode);
        if (
          event.type === "answer_ended" &&
          event.needsFollowUp &&
          state.followUpCountInSlot < limit &&
          state.remainingSeconds > event.slotFloorSeconds
        ) {
          return {
            transitioned: true,
            state: {
              ...state,
              subState: "followup",
              followUpCountInSlot: state.followUpCountInSlot + 1,
            },
          };
        }
        if (state.slotIndex + 1 < state.totalSlots) {
          return {
            transitioned: true,
            state: {
              ...state,
              subState: "questioning",
              slotIndex: state.slotIndex + 1,
              followUpCountInSlot: 0,
            },
          };
        }
        return { transitioned: true, state: { ...state, subState: "wrapup" } };
      }
      return { state, transitioned: false };

    case "wrapup":
      if (event.type === "closing_complete") {
        return {
          transitioned: true,
          state: { ...state, subState: "ended", askedClosingQuestion: true },
        };
      }
      return { state, transitioned: false };

    case "ended":
      return { state, transitioned: false, reason: "Interview already ended" };
  }
}

/* ------------------------------------------------------------------ */
/* Mode B Teaching-Loop FSM & Hint Ladder Leakage Guard (§7.10)       */
/* ------------------------------------------------------------------ */

export type TeachingStep =
  | "ask_question"
  | "candidate_answers"
  | "evaluate"
  | "feedback_now"
  | "queue_feedback"
  | "offer_next"
  | "hint"
  | "retry"
  | "compare_attempts"
  | "model_answer"
  | "session_summary";

export type FeedbackTiming = "immediate" | "per_question" | "end";

export type TeachingState = {
  step: TeachingStep;
  questionId: string;
  attemptNo: number;
  hintLevel: 0 | 1 | 2 | 3;
  feedbackTiming: FeedbackTiming;
  askedQuestionIds: string[];
};

export function nextHintLevel(current: 0 | 1 | 2 | 3): 1 | 2 | 3 | null {
  if (current === 0) return 1;
  if (current === 1) return 2;
  if (current === 2) return 3;
  return null;
}

/**
 * Hint-ladder leakage guard (TS-4, §7.10.2):
 * - Level 1: 0 expected-point or answer-bearing terms
 * - Level 2: 0 answer-bearing terms
 * - Level 3: at most 1 answer-bearing term
 */
export function checkHintLeakage(
  level: 1 | 2 | 3,
  hintText: string,
  answerBearingTerms: string[],
): { valid: boolean; leakedTerms: string[] } {
  const normalized = hintText.toLowerCase();
  const leakedTerms = answerBearingTerms.filter((term) => {
    const t = term.trim().toLowerCase();
    return t.length > 0 && normalized.includes(t);
  });

  if (level === 1 || level === 2) {
    return { valid: leakedTerms.length === 0, leakedTerms };
  }
  return { valid: leakedTerms.length <= 1, leakedTerms };
}

/* ------------------------------------------------------------------ */
/* Gemini Connection State Machine (§6.12)                            */
/* ------------------------------------------------------------------ */

export type GeminiConnectionState =
  | "connecting"
  | "live"
  | "go_away_received"
  | "reconnecting"
  | "failed"
  | "degraded"
  | "closed";

export type GeminiConnectionEvent =
  | "setup_complete"
  | "timeout_or_auth_error"
  | "go_away"
  | "turn_boundary"
  | "unexpected_close"
  | "resumed_with_handle"
  | "retries_exhausted"
  | "switch_to_fallback"
  | "interview_ended";

export function transitionGeminiConnection(
  current: GeminiConnectionState,
  event: GeminiConnectionEvent,
): GeminiConnectionState {
  if (event === "interview_ended") return "closed";
  switch (current) {
    case "connecting":
      if (event === "setup_complete") return "live";
      if (event === "timeout_or_auth_error") return "failed";
      return current;
    case "live":
      if (event === "go_away") return "go_away_received";
      if (event === "unexpected_close") return "reconnecting";
      if (event === "timeout_or_auth_error") return "failed";
      return current;
    case "go_away_received":
      if (event === "turn_boundary" || event === "unexpected_close") return "reconnecting";
      return current;
    case "reconnecting":
      if (event === "resumed_with_handle" || event === "setup_complete") return "live";
      if (event === "retries_exhausted" || event === "timeout_or_auth_error") return "failed";
      return current;
    case "failed":
      if (event === "switch_to_fallback") return "degraded";
      return "closed";
    case "degraded":
    case "closed":
      return current;
  }
}
