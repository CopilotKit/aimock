# New / unclassified model family: gemini-helium

Provider: gemini
Detected: 2026-12-19
Status: RESOLVED — decision recorded below and applied to the registry

This model family appeared in a live /models listing but matches no classification rule (include, exclude, -preview, gemma). drift-sync never silently classifies a new family.

## Decision

<!-- drift-sync never auto-classifies a new family. A HUMAN decides by
     setting the Decision line. drift-sync reads this note only while the
     family is still unclassified; once the registry classifies it, the
     note is a record, not an instruction. -->

Decision: INCLUDE (applied 2026-12-18 — includeFamilies.gemini in
`src/__tests__/drift/model-registry.ts`, with the `includeFamilies.gemini`
re-pin in `src/__tests__/drift/logic-pin.test.ts`, plus the static Gemini
/models wave in `src/__tests__/drift/models.drift.ts` and behavioural coverage
in `src/__tests__/drift/text-drift.test.ts`).

Rationale: GA text chat, classified on the live listing plus a live probe, not
on the name. It follows `gemini-4-hydrogen` and `gemini-4-neon` (INCLUDE).

- Provider: Google's changelog (2026-12-18) says "Gemini Helium
  (`gemini-helium`) generally available", on the free and paid tiers, and
  its model card points to migration guidance from Gemini Hydrogen. Model
  card: output Text; Live API not supported; no audio or image generation.
- Listing (2026-12-18, 11:17 PM PST): `displayName` and `description` both
  "Gemini Helium", with no preview, experimental or EAP marker.
  `supportedGenerationMethods: [generateContent, countTokens,
  batchGenerateContent]`, `inputTokenLimit: 1048576`, `outputTokenLimit:
  65536`, `thinking: true`. No `bidiGenerateContent`, `embedContent` or
  `predict`.
- Probe (2026-12-18, 11:17 PM PST, drift-live-pr run 50458519257 on PR #773,
  a temporary diagnostic since reverted): a plain text `generateContent` call
  returned **HTTP 200** with a text part ("pong"), `finishReason: "STOP"`,
  `modelVersion: "gemini-helium"` and `candidatesTokensDetails` `modality:
  "TEXT"`. The included `gemini-4-hydrogen` probed the same way in the same
  run returned the same shape.

It is the text surface aimock mocks. Not a voice/audio family, so no
`knownVoiceModelFamilies` edit is needed.

First flagged by the scheduled Fix Drift run 50453605245 (2026-12-18,
10:19 PM PST) and routed to needs-human PR #773.
