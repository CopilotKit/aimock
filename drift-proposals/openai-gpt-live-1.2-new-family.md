# New / unclassified model family: gpt-live-1.2

Provider: openai
Detected: 2026-12-19
Status: RESOLVED — decision recorded below and applied to the registry

This model family appeared in a live /models listing but matches no classification rule (include, exclude, -preview, gemma). drift-sync never silently classifies a new family.

## Decision

<!-- drift-sync never auto-classifies a new family. A HUMAN decides by
     setting the Decision line. drift-sync reads this note only while the
     family is still unclassified; once the registry classifies it, the
     note is a record, not an instruction. -->

Decision: EXCLUDE (applied 2026-12-18 — excludeFamilies.openai in
`src/__tests__/drift/model-registry.ts` AND knownVoiceModelFamilies in
`src/__tests__/drift/voice-models.ts`, in the same commit, with the
`excludeFamilies.openai` and `knownVoiceModelFamilies` re-pins in
`src/__tests__/drift/logic-pin.test.ts`, plus the static OpenAI /models wave
in `src/__tests__/drift/models.drift.ts` and behavioural coverage in
`src/__tests__/drift/text-drift.test.ts`).

Rationale: the next point release of the full-duplex voice line, so it follows
`gpt-live-1` and `gpt-live-1.1` (EXCLUDE). The normalizer keeps the `.2`
version token, so it does not collapse onto `gpt-live-1` and must be
enumerated. It is a VOICE family, so both disjoint sets need the entry:
`excludeFamilies.openai` silences the `/models` family canary, and
`knownVoiceModelFamilies` silences the realtime known-models canary.
Membership is a classification of the listing only; it does not claim aimock
mocks it. `src/ws-live.ts` is unchanged.

- Provider model card (developers.openai.com, read 2026-12-18): "Full-duplex
  voice model with live video input". Input audio, text and video; output
  audio and text. The only supported endpoint is the Live endpoint
  (`v1/live/sessions`).
- Listing (2026-12-18, 11:17 PM PST, drift-live-pr run 50458519257 on PR #773,
  a temporary diagnostic since reverted): `GET /v1/models/gpt-live-1.2`
  returned 200 with `id`, `object: "model"`, `created: 1797375733`
  (2026-12-15), `owned_by: "system"`, `shutdown_date: null`: the same shape as
  `gpt-live-1.1`. A `POST /v1/chat/completions` call returned 503 ("No
  available capacity was found for the model"), not a text turn.

First flagged by the scheduled Fix Drift run 50453605245 (2026-12-18,
10:19 PM PST) and routed to needs-human PR #773.
