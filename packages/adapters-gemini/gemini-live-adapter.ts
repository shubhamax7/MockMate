import type {
  Directive,
  VoiceConfig,
  VoiceSession,
  VoiceSessionEventMap,
} from "@ports/index";
import { assertPaidTermsForRealUserData, type GeminiConfig } from "./config";

/**
 * Gemini Live API Adapter (Handbook §4.2, §5.6, §8.1).
 *
 * Implements `VoiceSession` over the BidiGenerateContent stateful WebSocket.
 * Handles setup, base64 PCM16 16 kHz audio streaming, turn-boundary directives,
 * generationId tracking on interrupted/turnComplete, GoAway resumption, and usageMetadata.
 */

export interface WsLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (ev: unknown) => void): void;
}

export type WsFactory = (url: string) => WsLike;

export class GeminiLiveVoiceSession implements VoiceSession {
  private ws: WsLike | null = null;
  private listeners = new Map<keyof VoiceSessionEventMap, Set<(p: never) => void>>();
  private currentGenerationId = 1;
  private latestResumptionHandle: string | undefined;
  private setupComplete = false;

  constructor(
    private readonly geminiConfig: GeminiConfig,
    private readonly wsFactory: WsFactory = (url) => new WebSocket(url) as unknown as WsLike,
  ) {}

  async start(cfg: VoiceConfig): Promise<void> {
    assertPaidTermsForRealUserData(this.geminiConfig);

    const modelName = cfg.modelId || this.geminiConfig.liveModel;
    const url = `${this.geminiConfig.wsEndpointBase}?key=${encodeURIComponent(this.geminiConfig.apiKey!)}`;

    await new Promise<void>((resolve, reject) => {
      const ws = this.wsFactory(url);
      this.ws = ws;

      const onOpen = () => {
        const setupMsg = buildGeminiSetupPayload(modelName, cfg);
        ws.send(JSON.stringify(setupMsg));
      };

      const onMessage = (rawEv: unknown) => {
        const data = (rawEv as { data?: string }).data;
        if (typeof data !== "string") return;
        try {
          const parsed = JSON.parse(data) as Record<string, unknown>;
          if (!this.setupComplete && parsed["setupComplete"] !== undefined) {
            this.setupComplete = true;
            resolve();
            return;
          }
          this.handleServerMessage(parsed);
        } catch (err) {
          this.emit("error", {
            code: "PARSE_ERROR",
            message: err instanceof Error ? err.message : "Failed to parse Gemini message",
            retryable: false,
          });
        }
      };

      const onError = () => {
        const err = {
          code: "WS_ERROR",
          message: "Gemini Live WebSocket error",
          retryable: true,
        };
        this.emit("error", err);
        if (!this.setupComplete) reject(new Error(err.message));
      };

      const onClose = () => {
        if (!this.setupComplete) {
          reject(new Error("Gemini Live WebSocket closed before setupComplete"));
        }
      };

      ws.addEventListener("open", onOpen);
      ws.addEventListener("message", onMessage);
      ws.addEventListener("error", onError);
      ws.addEventListener("close", onClose);
    });
  }

  sendAudio(pcm16k20ms: Uint8Array): void {
    if (!this.ws || this.ws.readyState !== 1) return;
    const b64 = Buffer.from(pcm16k20ms).toString("base64");
    this.ws.send(
      JSON.stringify({
        realtimeInput: {
          audio: {
            data: b64,
            mimeType: "audio/pcm;rate=16000",
          },
        },
      }),
    );
  }

  sendDirective(d: Directive): void {
    if (!this.ws || this.ws.readyState !== 1) return;
    // Ordered turn-boundary directive (§7.5)
    this.ws.send(
      JSON.stringify({
        clientContent: {
          turns: [
            {
              role: "user",
              parts: [{ text: `[CONTROLLER_DIRECTIVE:${d.kind}] ${d.instruction}` }],
            },
          ],
          turnComplete: true,
        },
      }),
    );
  }

  sendToolResponse(callId: string, response: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== 1) return;
    this.ws.send(
      JSON.stringify({
        toolResponse: {
          functionResponses: [{ id: callId, response }],
        },
      }),
    );
  }

  on<K extends keyof VoiceSessionEventMap>(
    event: K,
    cb: (payload: VoiceSessionEventMap[K]) => void,
  ): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(cb as (p: never) => void);
    return () => {
      set?.delete(cb as (p: never) => void);
    };
  }

  async close(reason: string): Promise<void> {
    if (this.ws) {
      this.ws.close(1000, reason);
      this.ws = null;
    }
  }

  /** Exposed for contract testing against recorded Gemini server messages. */
  handleServerMessage(msg: Record<string, unknown>): void {
    // 1. Session resumption update
    const resumption = msg["sessionResumptionUpdate"] as
      | { newHandle?: string; resumable?: boolean }
      | undefined;
    if (resumption?.newHandle) {
      this.latestResumptionHandle = resumption.newHandle;
    }

    // 2. GoAway notice (~10 min connection limit, §4.2, §6.12)
    const goAway = msg["goAway"] as { timeLeft?: string } | undefined;
    if (goAway) {
      const timeLeftMs = parseGoAwayDurationMs(goAway.timeLeft);
      this.emit("goAway", {
        timeLeftMs,
        ...(this.latestResumptionHandle ? { resumptionHandle: this.latestResumptionHandle } : {}),
      });
    }

    // 3. Usage metadata (Probe P4)
    const usage = msg["usageMetadata"] as
      | {
          promptTokenCount?: number;
          cachedContentTokenCount?: number;
          responseTokenCount?: number;
          thoughtsTokenCount?: number;
        }
      | undefined;
    if (usage) {
      this.emit("usage", {
        provider: "gemini_live",
        model: this.geminiConfig.liveModel,
        ...(usage.promptTokenCount !== undefined ? { promptTokens: usage.promptTokenCount } : {}),
        ...(usage.cachedContentTokenCount !== undefined
          ? { cachedTokens: usage.cachedContentTokenCount }
          : {}),
        ...(usage.responseTokenCount !== undefined
          ? { responseTokens: usage.responseTokenCount }
          : {}),
        ...(usage.thoughtsTokenCount !== undefined ? { thoughtTokens: usage.thoughtsTokenCount } : {}),
      });
    }

    // 4. Server content (audio, transcriptions, interrupted, generationComplete, turnComplete)
    const sc = msg["serverContent"] as Record<string, unknown> | undefined;
    if (!sc) return;

    const modelTurn = sc["modelTurn"] as { parts?: { inlineData?: { data?: string; mimeType?: string } }[] } | undefined;
    if (modelTurn?.parts) {
      for (const part of modelTurn.parts) {
        const b64 = part.inlineData?.data;
        if (b64) {
          const pcm24k = new Uint8Array(Buffer.from(b64, "base64"));
          this.emit("audio", { generationId: this.currentGenerationId, pcm24k });
        }
      }
    }

    const inTx = sc["inputTranscription"] as { text?: string } | undefined;
    if (inTx?.text) {
      this.emit("transcript", { side: "in", text: inTx.text, final: false });
    }

    const outTx = sc["outputTranscription"] as { text?: string } | undefined;
    if (outTx?.text) {
      this.emit("transcript", { side: "out", text: outTx.text, final: false });
    }

    if (sc["interrupted"] === true) {
      const prevGen = this.currentGenerationId;
      this.currentGenerationId += 1;
      this.emit("interrupted", { generationId: prevGen });
    }

    if (sc["generationComplete"] === true) {
      this.emit("generationComplete", { generationId: this.currentGenerationId });
    }

    if (sc["turnComplete"] === true) {
      const completedGen = this.currentGenerationId;
      this.currentGenerationId += 1;
      this.emit("turnComplete", { generationId: completedGen });
    }
  }

  private emit<K extends keyof VoiceSessionEventMap>(event: K, payload: VoiceSessionEventMap[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const cb of set) {
      (cb as (p: VoiceSessionEventMap[K]) => void)(payload);
    }
  }
}

export function buildGeminiSetupPayload(modelId: string, cfg: VoiceConfig): Record<string, unknown> {
  const modelPath = modelId.startsWith("models/") ? modelId : `models/${modelId}`;
  return {
    setup: {
      model: modelPath,
      generationConfig: {
        responseModalities: ["AUDIO"],
      },
      systemInstruction: {
        parts: [{ text: cfg.systemInstruction }],
      },
      realtimeInputConfig: {
        automaticActivityDetection: {
          disabled: cfg.endpointing.manualActivityDetection ?? false,
          silenceDurationMs: cfg.endpointing.silenceDurationMs,
        },
      },
      ...(cfg.enableInputTranscription ? { inputAudioTranscription: {} } : {}),
      ...(cfg.enableOutputTranscription ? { outputAudioTranscription: {} } : {}),
      ...(cfg.enableContextCompression !== false
        ? { contextWindowCompression: { slidingWindow: {} } }
        : {}),
      ...(cfg.enableSessionResumption !== false
        ? {
            sessionResumption: cfg.resumptionHandle
              ? { handle: cfg.resumptionHandle }
              : {},
          }
        : {}),
    },
  };
}

function parseGoAwayDurationMs(durationStr: string | undefined): number {
  if (!durationStr) return 30_000;
  const match = durationStr.match(/^(\d+(?:\.\d+)?)s$/);
  return match ? Math.round(Number(match[1]) * 1000) : 30_000;
}
