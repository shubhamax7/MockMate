"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import {
  ArrowRight,
  BadgeCheck,
  BookOpen,
  CircleAlert,
  ClipboardList,
  FileText,
  Info,
  Languages,
  MessageSquare,
  Mic2,
  Printer,
  Quote,
  TriangleAlert,
} from "lucide-react";

import { DemoLabel } from "@/components/demo-label";
import { SpeechTimeline } from "@/components/charts/speech-timeline";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { useEffect, useState } from "react";
import { DEMO_INTERVIEWS } from "@/data/fixtures";
import { getReport } from "@/lib/repo";
import { cn } from "@/lib/utils";
import { modeLabel, roleLabel } from "@/lib/format";
import type { Confidence, MetricRecord, Report } from "@/types";

/* ------------------------------------------------------------------ */
/* Sub-components                                                       */
/* ------------------------------------------------------------------ */

const CONFIDENCE_LABELS: Record<Confidence, string> = {
  high: "High confidence",
  medium: "Medium confidence",
  low: "Low confidence",
  unavailable: "Unavailable",
};

function ConfidenceBadge({ confidence }: { confidence: Confidence }) {
  const tone =
    confidence === "high"
      ? "text-success"
      : confidence === "unavailable"
        ? "text-muted-foreground"
        : confidence === "low"
          ? "text-warning"
          : "text-muted-foreground";
  return (
    <span className={`shrink-0 text-[11px] font-medium ${tone}`}>
      {CONFIDENCE_LABELS[confidence]}
    </span>
  );
}

function MetricRow({ metric }: { metric: MetricRecord }) {
  return (
    <div className="rounded-lg border border-border bg-background p-3">
      <div className="flex items-start justify-between gap-2">
        <p className="text-sm font-medium">{metric.label}</p>
        <ConfidenceBadge confidence={metric.confidence} />
      </div>
      <p className="mt-1 text-xl font-semibold tabular-nums">
        {metric.value !== null ? (
          <>
            {metric.value}
            {metric.unit && (
              <span className="ml-1 text-sm font-normal text-muted-foreground">
                {metric.unit}
              </span>
            )}
          </>
        ) : (
          <span className="text-sm font-normal text-muted-foreground">
            Unavailable
          </span>
        )}
      </p>
      <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
        {metric.explanation}
      </p>
    </div>
  );
}

function EvidenceBlock({
  quote,
  timestamp,
  source,
  why,
}: {
  quote: string;
  timestamp: string;
  source: string;
  why: string;
}) {
  return (
    <div className="mt-3 rounded-lg border-l-2 border-primary bg-secondary/50 p-3">
      <p className="flex items-start gap-2 text-sm italic leading-relaxed">
        <Quote className="mt-0.5 size-3.5 shrink-0 text-primary" aria-hidden />
        &ldquo;{quote}&rdquo;
      </p>
      <p className="mt-2 text-xs text-muted-foreground tabular-nums">
        {source} · {timestamp}
      </p>
      <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
        <span className="font-medium text-foreground">
          Why this supports it:{" "}
        </span>
        {why}
      </p>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Tab types & bar                                                      */
/* ------------------------------------------------------------------ */

type ReportTab = "overview" | "questions" | "speech" | "language" | "plan";

const TABS: { id: ReportTab; label: string; icon: typeof FileText }[] = [
  { id: "overview", label: "Overview", icon: FileText },
  { id: "questions", label: "Questions", icon: MessageSquare },
  { id: "speech", label: "Speech", icon: Mic2 },
  { id: "language", label: "Language", icon: Languages },
  { id: "plan", label: "Practice plan", icon: BookOpen },
];

function TabBar({
  active,
  onChange,
}: {
  active: ReportTab;
  onChange: (tab: ReportTab) => void;
}) {
  return (
    <nav
      aria-label="Report sections"
      className="sticky top-0 z-10 border-b border-border bg-background/95 backdrop-blur print-hide"
    >
      <div className="mx-auto flex max-w-4xl gap-1 overflow-x-auto px-4 sm:px-6">
        {TABS.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => onChange(id)}
            aria-current={active === id ? "page" : undefined}
            className={cn(
              "flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-3 text-sm font-medium transition-colors",
              active === id
                ? "border-primary text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            <Icon className="size-3.5" aria-hidden />
            {label}
          </button>
        ))}
      </div>
    </nav>
  );
}

/* ------------------------------------------------------------------ */
/* Score ring helper                                                    */
/* ------------------------------------------------------------------ */

function ScoreRing({ score, label }: { score: number | null; label: string }) {
  const radius = 36;
  const circumference = 2 * Math.PI * radius;
  const pct = score !== null ? score / 100 : 0;
  const offset = circumference * (1 - pct);
  const color =
    score === null
      ? "hsl(var(--muted-foreground))"
      : score >= 70
        ? "hsl(var(--primary))"
        : score >= 50
          ? "hsl(var(--warning))"
          : "hsl(var(--destructive))";

  return (
    <div className="flex flex-col items-center gap-2">
      <svg width={88} height={88} className="-rotate-90">
        <circle
          cx={44}
          cy={44}
          r={radius}
          fill="none"
          stroke="hsl(var(--border))"
          strokeWidth={8}
        />
        <circle
          cx={44}
          cy={44}
          r={radius}
          fill="none"
          stroke={color}
          strokeWidth={8}
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          strokeLinecap="round"
          style={{ transition: "stroke-dashoffset 0.6s ease" }}
        />
        <text
          x={44}
          y={44}
          textAnchor="middle"
          dominantBaseline="central"
          className="rotate-90"
          style={{
            fill: "hsl(var(--foreground))",
            fontSize: 18,
            fontWeight: 600,
            transform: "rotate(90deg)",
            transformOrigin: "44px 44px",
          }}
        >
          {score ?? "—"}
        </text>
      </svg>
      <p className="text-xs text-muted-foreground">{label}</p>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Page                                                                 */
/* ------------------------------------------------------------------ */

export default function ReportPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? "";
  const [report, setReport] = useState<Report | undefined>(() => {
    return DEMO_INTERVIEWS.some((d) => d.id === id) ? getReport(id) : undefined;
  });
  const [mounted, setMounted] = useState(false);
  const [activeTab, setActiveTab] = useState<ReportTab>("overview");

  useEffect(() => {
    setMounted(true);
    setReport(getReport(id));
  }, [id]);

  if (!mounted && !report) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background px-4">
        <p className="text-sm text-muted-foreground">Loading report…</p>
      </div>
    );
  }

  if (!report) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background px-4">
        <Card className="max-w-md">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <CircleAlert className="size-5 text-warning" aria-hidden /> No
              report for this session
            </CardTitle>
            <CardDescription>
              Reports exist for mock interviews completed in this demo. Guided
              practice gives its feedback inside the session instead.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2">
            <Button asChild>
              <Link href="/interview/new">Start a mock interview</Link>
            </Button>
            <Button variant="outline" asChild>
              <Link href="/history">View history</Link>
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen flex-col bg-background">
      {/* Header */}
      <header className="border-b border-border print-hide">
        <div className="mx-auto flex h-14 max-w-4xl items-center justify-between gap-3 px-4 sm:px-6">
          <Button variant="ghost" size="sm" asChild>
            <Link href="/dashboard">← Dashboard</Link>
          </Button>
          <div className="flex items-center gap-2">
            <DemoLabel />
            <Button variant="outline" size="sm" onClick={() => window.print()}>
              <Printer className="size-4" /> Print
            </Button>
          </div>
        </div>
      </header>

      {/* Tab bar */}
      <TabBar active={activeTab} onChange={setActiveTab} />

      <main className="mx-auto w-full max-w-4xl flex-1 px-4 py-8 sm:px-6">
        {/* ── ALWAYS: session title ── */}
        <div className="mb-8">
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant="outline"
              className="border-border bg-secondary text-secondary-foreground"
            >
              {modeLabel(report.mode)}
            </Badge>
            <Badge
              variant="outline"
              className="border-border bg-secondary text-secondary-foreground"
            >
              {roleLabel(report.role)}
            </Badge>
            <span className="text-sm text-muted-foreground">
              {report.domainSummary} · {report.durationLabel}
            </span>
          </div>
          <h1 className="mt-3 text-2xl font-semibold tracking-tight">
            Interview report
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {report.evaluatedAnswers} evaluated answers · Session {report.sessionId}
          </p>
        </div>

        {/* ══════════ OVERVIEW TAB ══════════ */}
        {activeTab === "overview" && (
          <div className="space-y-8">
            {/* Score rings */}
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Assessment scores</CardTitle>
                <CardDescription>{report.evidenceQuality}</CardDescription>
              </CardHeader>
              <CardContent>
                <div className="flex flex-wrap justify-around gap-6 py-2">
                  <div className="flex flex-col items-center gap-3">
                    <ScoreRing score={report.technical.score} label="Technical" />
                    <div className="max-w-[160px] text-center">
                      <p className="text-sm font-medium">{report.technical.band}</p>
                      <ConfidenceBadge confidence={report.technical.reliability} />
                    </div>
                  </div>
                  <div className="flex flex-col items-center gap-3">
                    <ScoreRing score={report.communication.score} label="Communication" />
                    <div className="max-w-[160px] text-center">
                      <p className="text-sm font-medium">{report.communication.band}</p>
                      <ConfidenceBadge confidence={report.communication.reliability} />
                    </div>
                  </div>
                </div>

                <Alert className="mt-4">
                  <Info className="size-4" aria-hidden />
                  <AlertTitle>Scores are not grades</AlertTitle>
                  <AlertDescription className="text-xs">
                    {report.technical.note}
                  </AlertDescription>
                </Alert>
              </CardContent>
            </Card>

            {/* Strengths */}
            <section aria-labelledby="strengths-heading">
              <h2 id="strengths-heading" className="mb-4 flex items-center gap-2 text-lg font-semibold">
                <BadgeCheck className="size-5 text-primary" aria-hidden />
                Strengths
              </h2>
              <div className="space-y-4">
                {report.strengths.map((s) => (
                  <Card key={s.title}>
                    <CardHeader className="pb-2">
                      <CardTitle className="text-base">{s.title}</CardTitle>
                    </CardHeader>
                    <CardContent>
                      <p className="text-sm leading-relaxed text-muted-foreground">
                        {s.observation}
                      </p>
                      <EvidenceBlock
                        quote={s.evidence.quote}
                        timestamp={s.evidence.timestamp}
                        source={s.evidence.source}
                        why={s.evidence.why}
                      />
                    </CardContent>
                  </Card>
                ))}
              </div>
            </section>

            {/* Improvements */}
            <section aria-labelledby="improvements-heading">
              <h2 id="improvements-heading" className="mb-4 flex items-center gap-2 text-lg font-semibold">
                <TriangleAlert className="size-5 text-warning" aria-hidden />
                Areas to improve
              </h2>
              <div className="space-y-4">
                {report.improvements.map((imp) => (
                  <Card key={imp.title}>
                    <CardHeader className="pb-2">
                      <CardTitle className="text-base">{imp.title}</CardTitle>
                    </CardHeader>
                    <CardContent className="space-y-3">
                      <p className="text-sm leading-relaxed text-muted-foreground">
                        {imp.observedIssue}
                      </p>
                      <EvidenceBlock
                        quote={imp.evidence.quote}
                        timestamp={imp.evidence.timestamp}
                        source={imp.evidence.source}
                        why={imp.evidence.why}
                      />
                      <div className="rounded-lg bg-secondary/60 p-3">
                        <p className="text-xs font-medium">Why this matters</p>
                        <p className="mt-1 text-xs text-muted-foreground">
                          {imp.relevance}
                        </p>
                        <p className="mt-2 text-xs font-medium">Practice action</p>
                        <p className="mt-1 text-xs text-muted-foreground">
                          {imp.practiceAction}
                        </p>
                      </div>
                    </CardContent>
                  </Card>
                ))}
              </div>
            </section>

            {/* Quick nav to other tabs */}
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={() => setActiveTab("questions")}>
                Question drilldown <ArrowRight className="size-3.5" />
              </Button>
              <Button variant="outline" size="sm" onClick={() => setActiveTab("speech")}>
                Speech metrics <ArrowRight className="size-3.5" />
              </Button>
              <Button variant="outline" size="sm" onClick={() => setActiveTab("plan")}>
                Practice plan <ArrowRight className="size-3.5" />
              </Button>
            </div>
          </div>
        )}

        {/* ══════════ QUESTIONS TAB ══════════ */}
        {activeTab === "questions" && (
          <div className="space-y-6">
            <div>
              <h2 className="flex items-center gap-2 text-lg font-semibold">
                <ClipboardList className="size-5 text-primary" aria-hidden />
                Question-by-question breakdown
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">
                How each answer compared against the expected concepts. Missing
                items are what the evaluator expected but didn&apos;t hear.
              </p>
            </div>

            {report.questions.map((q, i) => (
              <Card key={q.id}>
                <CardHeader>
                  <div className="flex items-start justify-between gap-3">
                    <CardTitle className="text-sm font-medium text-muted-foreground">
                      Q{i + 1}
                    </CardTitle>
                    {q.missing.length === 0 ? (
                      <Badge className="bg-primary/10 text-primary border-primary/20">
                        Full coverage
                      </Badge>
                    ) : (
                      <Badge variant="outline" className="border-warning/40 text-warning bg-warning/10">
                        {q.missing.length} gap{q.missing.length > 1 ? "s" : ""}
                      </Badge>
                    )}
                  </div>
                  <p className="mt-1 text-base font-medium leading-snug">
                    {q.question}
                  </p>
                </CardHeader>
                <CardContent className="space-y-4">
                  {/* Response excerpt */}
                  <div className="rounded-lg border-l-2 border-muted bg-secondary/40 p-3">
                    <p className="text-xs font-medium text-muted-foreground mb-1">Your response excerpt</p>
                    <p className="text-sm italic leading-relaxed">&ldquo;{q.responseExcerpt}&rdquo;</p>
                    {q.evidenceRef && (
                      <p className="mt-1 text-xs text-muted-foreground tabular-nums">{q.evidenceRef}</p>
                    )}
                  </div>

                  {/* Concepts grid */}
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div>
                      <p className="mb-2 text-xs font-medium text-muted-foreground">
                        ✓ Demonstrated
                      </p>
                      <ul className="space-y-1">
                        {q.demonstrated.map((c) => (
                          <li key={c} className="flex items-center gap-1.5 text-xs">
                            <span className="size-1.5 rounded-full bg-primary shrink-0" />
                            {c}
                          </li>
                        ))}
                        {q.demonstrated.length === 0 && (
                          <li className="text-xs text-muted-foreground">None recorded</li>
                        )}
                      </ul>
                    </div>
                    <div>
                      <p className="mb-2 text-xs font-medium text-muted-foreground">
                        ✗ Missing / incomplete
                      </p>
                      <ul className="space-y-1">
                        {q.missing.map((c) => (
                          <li key={c} className="flex items-center gap-1.5 text-xs">
                            <span className="size-1.5 rounded-full bg-warning shrink-0" />
                            {c}
                          </li>
                        ))}
                        {q.missing.length === 0 && (
                          <li className="text-xs text-muted-foreground">None — good coverage</li>
                        )}
                      </ul>
                    </div>
                  </div>

                  {/* Evaluator feedback */}
                  <div className="rounded-lg border border-border bg-background p-3">
                    <p className="text-xs font-medium mb-1">Evaluator note</p>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      {q.evaluatorFeedback}
                    </p>
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        )}

        {/* ══════════ SPEECH TAB ══════════ */}
        {activeTab === "speech" && (
          <div className="space-y-6">
            <div>
              <h2 className="flex items-center gap-2 text-lg font-semibold">
                <Mic2 className="size-5 text-primary" aria-hidden />
                Speech delivery metrics
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">
                Calculated deterministically from the transcript and audio
                timestamps. Confidence reflects transcript quality, not AI
                inference.
              </p>
            </div>

            {/* Metrics grid */}
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <MetricRow metric={report.speech.wpm} />
              <MetricRow metric={report.speech.speakingDuration} />
              <MetricRow metric={report.speech.pauseDuration} />
              <MetricRow metric={report.speech.fillers} />
              <MetricRow metric={report.speech.interruptions} />
              <MetricRow metric={report.speech.transcriptCoverage} />
            </div>

            {/* Timeline */}
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Speaking timeline</CardTitle>
                <CardDescription>
                  Speech (teal) and silence (grey) across the session.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <SpeechTimeline segments={report.speech.timeline} />
                <p className="mt-3 text-xs text-muted-foreground">
                  Demo timeline — derived from scripted fixture data, not real
                  audio analysis.
                </p>
              </CardContent>
            </Card>

            <Alert>
              <Info className="size-4" aria-hidden />
              <AlertTitle>About speech metrics</AlertTitle>
              <AlertDescription className="text-xs">
                Words per minute and filler counts are computed from the
                transcript text. Silence duration is from audio timestamps.
                Transcription errors propagate directly into these numbers —
                treat low-confidence metrics as directional only.
              </AlertDescription>
            </Alert>
          </div>
        )}

        {/* ══════════ LANGUAGE TAB ══════════ */}
        {activeTab === "language" && (
          <div className="space-y-6">
            <div>
              <h2 className="flex items-center gap-2 text-lg font-semibold">
                <Languages className="size-5 text-primary" aria-hidden />
                Language and grammar feedback
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">
                Specific word-level observations with corrections and
                explanations. Items marked uncertain had low transcription
                confidence and may misrepresent what you said.
              </p>
            </div>

            {report.languageFeedback.length === 0 ? (
              <Card>
                <CardContent className="py-10 text-center text-sm text-muted-foreground">
                  No language feedback items for this session.
                </CardContent>
              </Card>
            ) : (
              <div className="space-y-4">
                {report.languageFeedback.map((item, i) => (
                  <Card key={i} className={item.transcriptionUncertain ? "opacity-75" : ""}>
                    <CardContent className="pt-4 space-y-3">
                      {item.transcriptionUncertain && (
                        <Badge variant="outline" className="text-xs border-warning/40 text-warning bg-warning/10">
                          Transcription uncertain — verify before acting on this
                        </Badge>
                      )}
                      <div className="grid gap-3 sm:grid-cols-2">
                        <div>
                          <p className="text-xs font-medium text-muted-foreground mb-1">
                            Original
                          </p>
                          <p className="text-sm leading-relaxed line-through decoration-destructive/60">
                            {item.original}
                          </p>
                        </div>
                        <div>
                          <p className="text-xs font-medium text-muted-foreground mb-1">
                            Suggested correction
                          </p>
                          <p className="text-sm font-medium leading-relaxed text-primary">
                            {item.correction}
                          </p>
                        </div>
                      </div>
                      <Separator />
                      <div className="flex items-start gap-2">
                        <p className="text-xs leading-relaxed text-muted-foreground">
                          <span className="font-medium text-foreground">Why: </span>
                          {item.explanation}
                        </p>
                        {item.meaningPreserved && (
                          <Badge variant="outline" className="shrink-0 text-xs">
                            Meaning preserved
                          </Badge>
                        )}
                      </div>
                    </CardContent>
                  </Card>
                ))}
              </div>
            )}

            {/* Resume feedback */}
            {report.resumeFeedback.length > 0 && (
              <section>
                <h2 className="mb-3 flex items-center gap-2 text-lg font-semibold">
                  <FileText className="size-5 text-primary" aria-hidden />
                  Resume and project notes
                </h2>
                <ul className="space-y-2">
                  {report.resumeFeedback.map((obs, i) => (
                    <li
                      key={i}
                      className="rounded-lg border border-border bg-card p-3 text-sm leading-relaxed"
                    >
                      {obs}
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        )}

        {/* ══════════ PRACTICE PLAN TAB ══════════ */}
        {activeTab === "plan" && (
          <div className="space-y-8">
            <div>
              <h2 className="flex items-center gap-2 text-lg font-semibold">
                <BookOpen className="size-5 text-primary" aria-hidden />
                Practice plan
              </h2>
              <p className="mt-1 text-sm text-muted-foreground">
                Three drills that map directly to this report&apos;s priority
                improvement areas.
              </p>
            </div>

            <div className="grid gap-4 sm:grid-cols-3">
              {report.practicePlan.map((action) => (
                <Link
                  key={action.title}
                  href={action.href}
                  className="group rounded-xl border border-border bg-card p-4 transition-colors hover:bg-accent"
                >
                  <p className="text-sm font-medium">{action.title}</p>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                    {action.description}
                  </p>
                  <p className="mt-3 flex items-center gap-1 text-xs font-medium text-primary">
                    Open drill{" "}
                    <ArrowRight className="size-3 transition-transform group-hover:translate-x-0.5" />
                  </p>
                </Link>
              ))}
            </div>

            <Separator />

            {/* Methodology */}
            <section>
              <h2 className="mb-4 text-lg font-semibold">
                Methodology and limitations
              </h2>
              <div className="grid gap-4 sm:grid-cols-2">
                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm">
                      Deterministic (code)
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
                    <ul className="list-disc space-y-1.5 pl-4 text-xs leading-relaxed text-muted-foreground">
                      {report.methodology.deterministic.map((item, i) => (
                        <li key={i}>{item}</li>
                      ))}
                    </ul>
                  </CardContent>
                </Card>
                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm">Model-generated</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <ul className="list-disc space-y-1.5 pl-4 text-xs leading-relaxed text-muted-foreground">
                      {report.methodology.modelGenerated.map((item, i) => (
                        <li key={i}>{item}</li>
                      ))}
                    </ul>
                  </CardContent>
                </Card>
                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm">Unavailable</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <ul className="list-disc space-y-1.5 pl-4 text-xs leading-relaxed text-muted-foreground">
                      {report.methodology.unavailable.map((item, i) => (
                        <li key={i}>{item}</li>
                      ))}
                    </ul>
                  </CardContent>
                </Card>
                <Card>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm">Limitations</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      {report.methodology.limitations}
                    </p>
                  </CardContent>
                </Card>
              </div>

              <p className="mt-6 text-xs text-muted-foreground">
                Demo build: this report is a fully scripted sample fixture
                adapted to your session&apos;s configuration — it does not
                analyse real audio.
              </p>
            </section>
          </div>
        )}
      </main>
    </div>
  );
}
