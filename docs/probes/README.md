# Phase 0 Technical Probes (Handbook Chapter 13, Appendix F)

Each probe settles a critical unverified assumption before scaling implementation:

| Probe | Question | Status |
| --- | --- | --- |
| P1 | Does `gemini-3.8-live` return per-word offsets in `inputTranscription`? | Pending live run (`GEMINI_API_KEY` required) |
| P2 | Which turn-boundary directive mechanism (`propose_transition` tool vs `clientContent`) has highest obedience and lowest M1 delta? | Pending live run |
| P3 | Does any old-response audio arrive after `serverContent.interrupted`? | Pending live run |
| P4 | Does `usageMetadata` in a 30-min Live session follow the lower bound ($0.51) or upper bound ($1.69)? | Pending live run |
| P5 | What are the practical concurrent-session and RPM limits on a paid-tier key? | Pending live run |
| P6 | Accuracy of `gemini-3.5-transcribe` word timestamps on Indian-English & code-mixed clips | Pending live run |
| P7 | Which transcribers retain fillers (`uh`, `um`) and repeats? | Pending live run |
| P12 | Hinglish handling in Live & Transcribe | Pending live run |

## Running Probe EX-01 (Hello, Live)

```bash
GEMINI_API_KEY=your_paid_key GEMINI_TIER=paid npx tsx scripts/probes/run-probe-hello-live.ts
```

Note: Never commit real candidate audio, resumes, or API keys. Keep all probe results under `docs/probes/P*.md` with synthetic or consenting-author data only.
