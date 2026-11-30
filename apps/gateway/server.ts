import http from "node:http";
import { z } from "zod";
import { buildInterviewPlan } from "@core/planner";
import { SystemClock } from "@core/timeline";
import type { Clock } from "@ports/index";
import { InMemoryDatabase } from "@db/in-memory-store";
import { SEED_QUESTIONS } from "@db/seed-questions";

/**
 * Node.js Realtime Gateway HTTP API (Handbook §8.3, §12.3.7).
 *
 * Uses zero-dependency `node:http` + `zod` for request validation and
 * `application/problem+json` error responses.
 */

const CreateInterviewSchema = z.object({
  mode: z.enum(["mock", "coach"]),
  plannedDurationS: z.union([z.literal(900), z.literal(1800), z.literal(2700)]).default(1800),
});

const SaveConfigSchema = z.object({
  ageConfirmed: z.boolean(),
  consentProcessAudio: z.boolean(),
  domains: z.array(z.number().int().min(1).max(15)).min(1),
  difficulty: z.enum(["easy", "medium", "hard", "adaptive"]).default("medium"),
  role: z.string().max(120).default("sde"),
  language: z.string().default("en-IN"),
  seed: z.number().int().optional(),
});

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function sendProblem(
  res: http.ServerResponse,
  status: number,
  code: string,
  detail: string,
): void {
  res.writeHead(status, { "content-type": "application/problem+json; charset=utf-8" });
  res.end(JSON.stringify({ status, code, detail }));
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf-8").trim();
  return raw ? JSON.parse(raw) : {};
}

export function createGatewayHandler(
  db: InMemoryDatabase,
  _clock: Clock = new SystemClock(),
): http.RequestListener {
  return async (req, res) => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = url.pathname;

    // Health checks (§8.3, §12.3.7)
    if (method === "GET" && pathname === "/healthz") {
      return sendJson(res, 200, { ok: true });
    }
    if (method === "GET" && pathname === "/readyz") {
      return sendJson(res, 200, { ok: true, db: "ready" });
    }

    // Local auth stub (Version A single-user; Version B replaces via AuthProvider port)
    const userId =
      (typeof req.headers["x-user-id"] === "string" && req.headers["x-user-id"].trim()) ||
      "local-user";

    try {
      // POST /api/interviews
      if (method === "POST" && pathname === "/api/interviews") {
        const parsed = CreateInterviewSchema.safeParse(await readJsonBody(req));
        if (!parsed.success) {
          return sendProblem(res, 400, "INVALID_REQUEST", parsed.error.message);
        }
        const row = db.createInterview({
          userId,
          mode: parsed.data.mode,
          plannedDurationS: parsed.data.plannedDurationS,
        });
        return sendJson(res, 201, { id: row.id, status: row.status });
      }

      // PUT /api/interviews/:id/config
      const configMatch = pathname.match(/^\/api\/interviews\/([^/]+)\/config$/);
      if (method === "PUT" && configMatch) {
        const interviewId = configMatch[1]!;
        const parsed = SaveConfigSchema.safeParse(await readJsonBody(req));
        if (!parsed.success) {
          return sendProblem(res, 400, "INVALID_CONFIG", parsed.error.message);
        }
        const existing = db.getInterviewForUser(interviewId, userId);
        if (!existing) return sendProblem(res, 404, "NOT_FOUND", "Interview not found");

        const tr = db.transitionInterviewStatus(
          interviewId,
          userId,
          "draft",
          "config_saved",
          {
            schemaValid: true,
            ageConfirmed: parsed.data.ageConfirmed,
            consentRecorded: parsed.data.consentProcessAudio,
          },
        );
        if (!tr.ok) {
          return sendProblem(res, tr.code === "CONFLICT" ? 409 : 400, tr.code, tr.reason);
        }
        const liveRow = db.interviews.get(interviewId)!;
        liveRow.config = parsed.data;
        return sendJson(res, 200, { status: tr.row.status });
      }

      // POST /api/interviews/:id/ready
      const readyMatch = pathname.match(/^\/api\/interviews\/([^/]+)\/ready$/);
      if (method === "POST" && readyMatch) {
        const interviewId = readyMatch[1]!;
        const existing = db.getInterviewForUser(interviewId, userId);
        if (!existing) return sendProblem(res, 404, "NOT_FOUND", "Interview not found");

        const cfg = existing.config as Partial<z.infer<typeof SaveConfigSchema>>;
        const plan = buildInterviewPlan(
          {
            interviewId,
            plannedDurationS: existing.plannedDurationS,
            domains: cfg.domains ?? [1, 4, 5, 6, 10],
            difficulty: cfg.difficulty ?? "medium",
            ...(cfg.seed !== undefined ? { seed: cfg.seed } : {}),
          },
          SEED_QUESTIONS,
        );
        db.plans.set(interviewId, plan);

        const tr = db.transitionInterviewStatus(interviewId, userId, "configured", "no_resume");
        if (!tr.ok) {
          return sendProblem(res, 409, tr.code, tr.reason);
        }

        return sendJson(res, 200, {
          status: tr.row.status,
          planPreview: {
            slotCount: plan.slots.length,
            domains: [...new Set(plan.slots.map((s) => s.domainName))],
          },
        });
      }

      // POST /api/interviews/:id/start -> mint one-time WS ticket
      const startMatch = pathname.match(/^\/api\/interviews\/([^/]+)\/start$/);
      if (method === "POST" && startMatch) {
        const interviewId = startMatch[1]!;
        const existing = db.getInterviewForUser(interviewId, userId);
        if (!existing) return sendProblem(res, 404, "NOT_FOUND", "Interview not found");
        if (existing.status !== "ready" && existing.status !== "lobby") {
          return sendProblem(res, 409, "INVALID_STATE", `Cannot start from ${existing.status}`);
        }
        const ticket = db.mintWsTicket(interviewId, userId, 60_000);
        return sendJson(res, 200, {
          wsUrl: `ws://localhost:${process.env["PORT"] ?? "4767"}/ws`,
          ticket,
          expiresInS: 60,
        });
      }

      // POST /api/interviews/:id/finish
      const finishMatch = pathname.match(/^\/api\/interviews\/([^/]+)\/finish$/);
      if (method === "POST" && finishMatch) {
        const interviewId = finishMatch[1]!;
        const idempotencyKey = req.headers["idempotency-key"];
        if (typeof idempotencyKey !== "string" || !idempotencyKey.trim()) {
          return sendProblem(res, 400, "MISSING_IDEMPOTENCY_KEY", "Idempotency-Key header required");
        }
        const result = await db.acceptFinish(interviewId, userId, idempotencyKey.trim());
        if (result.outcome === "not_found") {
          return sendProblem(res, 404, "NOT_FOUND", "Interview not found");
        }
        if (result.outcome === "conflict") {
          return sendProblem(
            res,
            409,
            "ALREADY_FINISHING",
            `Interview is already in status ${result.status}`,
          );
        }
        return sendJson(res, 200, { status: result.row.status });
      }

      // DELETE /api/interviews/:id
      const deleteMatch = pathname.match(/^\/api\/interviews\/([^/]+)$/);
      if (method === "DELETE" && deleteMatch) {
        const interviewId = deleteMatch[1]!;
        const receipt = await db.requestAndExecuteDeletion(interviewId, userId);
        if (!receipt) return sendProblem(res, 404, "NOT_FOUND", "Interview not found");
        return sendJson(res, 200, { receiptId: receipt.receiptId, receipt });
      }

      return sendProblem(res, 404, "ROUTE_NOT_FOUND", `${method} ${pathname} not found`);
    } catch (err) {
      return sendProblem(
        res,
        500,
        "INTERNAL_ERROR",
        err instanceof Error ? err.message : "Unexpected gateway error",
      );
    }
  };
}

// Start server if invoked directly
const isDirectMain =
  typeof process !== "undefined" &&
  process.argv[1] &&
  process.argv[1].endsWith("server.ts");

if (isDirectMain) {
  const port = Number(process.env["PORT"] ?? "4767");
  const clock = new SystemClock();
  const db = new InMemoryDatabase(clock);
  const server = http.createServer(createGatewayHandler(db, clock));
  server.listen(port, "127.0.0.1", () => {
    console.log(JSON.stringify({ ts: new Date().toISOString(), event: "gateway_listening", port }));
  });
}
