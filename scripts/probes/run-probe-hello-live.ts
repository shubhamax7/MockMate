/**
 * Exercise EX-01 / Probe P1 & P4 Starter Script (Handbook §13.1, Appendix G.2).
 *
 * Connects to Gemini Live via `GeminiLiveVoiceSession`, streams 5 seconds of
 * synthetic 16 kHz PCM16 audio, logs all normalized events & usageMetadata.
 */
import { loadGeminiConfig } from "../../packages/adapters-gemini/config";
import { GeminiLiveVoiceSession } from "../../packages/adapters-gemini/gemini-live-adapter";

async function main() {
  const cfg = loadGeminiConfig();
  const session = new GeminiLiveVoiceSession(cfg);

  const unsubs = [
    session.on("transcript", (t) => console.log("[transcript]", t)),
    session.on("audio", (a) =>
      console.log("[audio]", { generationId: a.generationId, bytes: a.pcm24k.byteLength }),
    ),
    session.on("usage", (u) => console.log("[usageMetadata]", u)),
    session.on("turnComplete", (t) => console.log("[turnComplete]", t)),
    session.on("error", (e) => console.error("[error]", e)),
  ];

  await session.start({
    interviewId: "probe-ex01",
    modelId: cfg.liveModel,
    mode: "mock",
    systemPromptVersion: "probe-v1",
    systemInstruction: "You are a concise technical interviewer. Acknowledge briefly.",
    endpointing: { silenceDurationMs: 500 },
    enableInputTranscription: true,
    enableOutputTranscription: true,
    wordTimestamps: true,
  });

  // Stream 2 seconds of silent 16 kHz PCM16 (100 frames of 20 ms)
  const silenceFrame = new Uint8Array(640);
  for (let i = 0; i < 100; i++) {
    session.sendAudio(silenceFrame);
    await new Promise((r) => setTimeout(r, 20));
  }

  await new Promise((r) => setTimeout(r, 3000));
  unsubs.forEach((u) => u());
  await session.close("probe_complete");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
