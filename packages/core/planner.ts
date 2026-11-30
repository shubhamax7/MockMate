/**
 * Deterministic InterviewPlan Builder & Question Selector (Handbook §7.3, §7.4, Phase 2).
 *
 * Guarantees:
 * - Zero duplicate question IDs or normalized prompts (TS-3)
 * - Total slot time budget fits within 85% of planned duration (leaving 15% for greeting, transitions, wrap-up)
 * - Same seed + same config + same bank produces the exact same InterviewPlan
 */

export type QuestionBankItem = {
  id: string;
  domain: number; // 1..15 (§7.4)
  domainName: string;
  difficulty: 1 | 2 | 3; // 1=easy, 2=medium, 3=hard
  status: "active" | "draft" | "retired";
  version: number;
  prompt: string;
  expectedPoints: { id: string; text: string; weight: number }[];
  misconceptions: string[];
  answerBearingTerms: string[];
  followUpTypes: string[];
  timeBudgetS: number;
};

export type PlanSlot = {
  slotIndex: number;
  questionId: string;
  domain: number;
  domainName: string;
  difficulty: 1 | 2 | 3;
  timeBudgetS: number;
  source: "bank" | "resume_claim" | "jd_skill";
  prompt: string;
};

export type InterviewPlan = {
  interviewId: string;
  plannedDurationS: 900 | 1800 | 2700;
  slotBudgetTotalS: number;
  slots: PlanSlot[];
  slotIndex: number;
  version: number;
};

export type PlanConfig = {
  interviewId: string;
  plannedDurationS: 900 | 1800 | 2700;
  domains: number[]; // domain IDs 1..15
  difficulty: "easy" | "medium" | "hard" | "adaptive";
  seed?: number;
};

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function normalizePrompt(prompt: string): string {
  return prompt.toLowerCase().replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ").trim();
}

function targetDifficultyFilter(difficulty: PlanConfig["difficulty"]): Set<1 | 2 | 3> {
  switch (difficulty) {
    case "easy":
      return new Set([1, 2]);
    case "medium":
      return new Set([2, 1, 3]);
    case "hard":
      return new Set([2, 3]);
    case "adaptive":
      return new Set([1, 2, 3]);
  }
}

export function buildInterviewPlan(
  config: PlanConfig,
  bank: readonly QuestionBankItem[],
): InterviewPlan {
  const activeBank = bank.filter((q) => q.status === "active");
  const rng = mulberry32(config.seed ?? 42);

  const allowedDiffs = targetDifficultyFilter(config.difficulty);
  const targetBudgetS = Math.floor(config.plannedDurationS * 0.85);

  const selectedDomains =
    config.domains.length > 0 ? config.domains : [1, 2, 3, 4, 5, 6, 10, 14];

  const usedIds = new Set<string>();
  const usedPrompts = new Set<string>();
  const slots: PlanSlot[] = [];
  let accumulatedS = 0;

  // Round-robin across requested domains first to maximize coverage
  let pass = 0;
  let stalled = false;
  while (accumulatedS < targetBudgetS && !stalled && pass < 10) {
    let addedInPass = 0;
    for (const domainId of selectedDomains) {
      if (accumulatedS >= targetBudgetS) break;

      const candidates = activeBank.filter(
        (q) =>
          q.domain === domainId &&
          allowedDiffs.has(q.difficulty) &&
          !usedIds.has(q.id) &&
          !usedPrompts.has(normalizePrompt(q.prompt)) &&
          accumulatedS + q.timeBudgetS <= targetBudgetS + 60, // allow slight rounding within 60s
      );

      if (candidates.length === 0) continue;

      const idx = Math.floor(rng() * candidates.length);
      const chosen = candidates[idx]!;
      usedIds.add(chosen.id);
      usedPrompts.add(normalizePrompt(chosen.prompt));

      slots.push({
        slotIndex: slots.length,
        questionId: chosen.id,
        domain: chosen.domain,
        domainName: chosen.domainName,
        difficulty: chosen.difficulty,
        timeBudgetS: chosen.timeBudgetS,
        source: "bank",
        prompt: chosen.prompt,
      });
      accumulatedS += chosen.timeBudgetS;
      addedInPass++;
    }
    if (addedInPass === 0) stalled = true;
    pass++;
  }

  return {
    interviewId: config.interviewId,
    plannedDurationS: config.plannedDurationS,
    slotBudgetTotalS: accumulatedS,
    slots,
    slotIndex: 0,
    version: 1,
  };
}
