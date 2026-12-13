# New / unclassified model family: gpt-6.3-astra-healthcare

Provider: openai
Detected: 2026-12-12
Status: RESOLVED — decision recorded below and applied to the registry

This model family appeared in a live /models listing but matches no classification rule (include, exclude, -preview, gemma). drift-sync never silently classifies a new family.

## Decision
<!-- drift-sync never auto-classifies a new family. A HUMAN decides, by
     changing the line below to either:

       Decision: include   — aimock mocks this family on the chat surface
       Decision: exclude   — wrong modality / retired / preview; not ours

     The NEXT drift-sync run then applies the mechanical registry edit to
     includeFamilies or excludeFamilies respectively, and re-pins that
     set's membership checksum in the same commit (still zero-LLM: this
     is a human-authored decision, not generated code). -->

Decision: INCLUDE (applied 2026-12-12 — includeFamilies.openai in
`src/__tests__/drift/model-registry.ts`, with the `includeFamilies.openai`
re-pin in `src/__tests__/drift/logic-pin.test.ts`, plus the static OpenAI
/models wave in `src/__tests__/drift/models.drift.ts` and behavioural coverage
in `src/__tests__/drift/text-drift.test.ts`).

Rationale: `-healthcare` variant of `gpt-6.3-astra` (included in the same commit), classified on a live probe, not on the name. The normalizer keeps the `-healthcare` token, so it is its own family and must be enumerated.

- Listing (2026-12-12, 9:09 PM PST): `GET /v1/models/gpt-6.3-astra-healthcare` returned 200
  with `id`, `object: "model"`, `created: 1796440342 (2026-12-04)`,
  `owned_by: "system"`, `shutdown_date: null`, with no capability field and
  no preview or early-access marker: the same shape as `gpt-6.2-astra`.
- Probe (2026-12-12, 9:09 PM PST, drift-live-pr run 49069930838 on PR #739, a
  temporary diagnostic since reverted): a minimal `POST /v1/chat/completions`
  returned **HTTP 200**, `object: "chat.completion"`, `finish_reason: "stop"`
  and an assistant text turn ("pong"); the response `model` field was
  `gpt-6.3-astra`. `POST /v1/responses` returned **HTTP 200**, `status: "completed"`,
  with a `message` output carrying an `output_text` part ("pong"). The included
  `gpt-6.2-astra` probed the same way in the same run returned the same shape.

It is the text surface aimock mocks. Not a voice/audio family (no realtime /
audio / live / transcribe / whisper / voice / tts token), so no
`knownVoiceModelFamilies` edit is needed.

First flagged by the scheduled Drift Tests run 48940034673 (2026-12-11,
10:09 PM PST) and routed to needs-human PR #707.
