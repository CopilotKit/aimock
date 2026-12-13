# New / unclassified model family: gemini-transcribe-1

Provider: gemini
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

Decision: EXCLUDE (applied 2026-12-12 — excludeFamilies.gemini in
`src/__tests__/drift/model-registry.ts`, with the `excludeFamilies.gemini`
re-pin in `src/__tests__/drift/logic-pin.test.ts`, plus the static Gemini
/models wave in `src/__tests__/drift/models.drift.ts` and behavioural coverage
in `src/__tests__/drift/text-drift.test.ts`).

Rationale: wrong modality — speech->text, not text generation. Google's model
card for Gemini Transcribe 1 (published 2026-12-10) describes it as the
successor to Gemini 3.5 Transcribe, with audio input and text output. It
emits no chat completion of its own: the text it returns is a transcript of
the caller's audio. That is the audio canary's domain, not this text check.

NOT rejected for the "transcribe" substring. The deciding evidence is the
provider-declared input/output signature, the same instrument used for
`gemini-3.5-transcribe` / `gemini-3.5-transcribe-live`, which this decision
mirrors. As with those, Gemini voice families are classified in the registry
only: the realtime canary reads only the OpenAI listing, so no
`knownVoiceModelFamilies` edit is needed. The streaming sibling
`gemini-transcribe-live-1` is a distinct family; it is not in the listing
yet and gets its own flag when it appears.

Membership in `excludeFamilies` is a CLASSIFICATION for the `/models` listing
check in `models.drift.ts` and nothing more: it says the family is accounted
for, not which endpoints aimock implements for it.

First flagged by the scheduled Drift Tests run 48940034673 (2026-12-11,
10:09 PM PST) and routed to needs-human PR #707.
