/**
 * Gemini Provider Configuration (Handbook §4.2, §8.6, §12.2.6, D-21).
 *
 * Model IDs are deployment configuration, never hardcoded constants.
 */

export type GeminiTier = "paid" | "free";

export type GeminiConfig = {
  apiKey: string | null;
  tier: GeminiTier;
  allowFreeTierRisk: boolean;
  liveModel: string;
  transcribeModel: string;
  evalModel: string;
  wsEndpointBase: string;
};

export function loadGeminiConfig(env: Record<string, string | undefined> = process.env): GeminiConfig {
  const tierRaw = (env["GEMINI_TIER"] ?? "paid").toLowerCase();
  const tier: GeminiTier = tierRaw === "free" ? "free" : "paid";

  return {
    apiKey: env["GEMINI_API_KEY"]?.trim() || null,
    tier,
    allowFreeTierRisk: env["ALLOW_FREE_TIER_RISK"] === "1",
    liveModel: env["LIVE_MODEL"]?.trim() || "gemini-3.8-live",
    transcribeModel: env["TRANSCRIBE_MODEL"]?.trim() || "gemini-3.5-transcribe",
    evalModel: env["EVAL_MODEL"]?.trim() || "gemini-3.8-flash",
    wsEndpointBase:
      env["GEMINI_LIVE_WS_ENDPOINT"]?.trim() ||
      "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
  };
}

/**
 * Enforces the BYOK / unpaid-terms guard (§4.3, §12.2.6):
 * real user audio or resumes must never be sent under unpaid terms without explicit override.
 */
export function assertPaidTermsForRealUserData(cfg: GeminiConfig): void {
  if (!cfg.apiKey) {
    throw new Error("GEMINI_API_KEY is not configured");
  }
  if (cfg.tier === "free" && !cfg.allowFreeTierRisk) {
    throw new Error(
      "Refusing to process user audio/resume with GEMINI_TIER=free (unpaid terms allow human review). Set GEMINI_TIER=paid or ALLOW_FREE_TIER_RISK=1 for synthetic-only tests.",
    );
  }
}
