# New / unclassified model family: gemini-4-helium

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

Rationale: the Gemini-4-named alias of `gemini-helium` (INCLUDE), so it gets
the same classification. Classified on the live listing plus a live probe, not
on the name. Google's documentation names only `gemini-helium`; this id is
listed beside it with the same record.

- Listing (2026-12-18, 11:17 PM PST): `displayName` and `description` both
  "Gemini 4 Helium", with no preview, experimental or EAP marker.
  `supportedGenerationMethods: [generateContent, countTokens,
  batchGenerateContent]`, `inputTokenLimit: 1048576`, `outputTokenLimit:
  65536`, `thinking: true`: identical to `gemini-helium` and
  `gemini-4-hydrogen`. No `bidiGenerateContent`, `embedContent` or `predict`.
- Probe (2026-12-18, 11:17 PM PST, drift-live-pr run 50458519257 on PR #773,
  a temporary diagnostic since reverted): a plain text `generateContent` call
  returned **HTTP 200** with a text part ("pong"), `finishReason: "STOP"`,
  `candidatesTokensDetails` `modality: "TEXT"`, and `modelVersion:
  "gemini-helium"`: the request is served by the same model as
  `gemini-helium`.

It is the text surface aimock mocks. Not a voice/audio family, so no
`knownVoiceModelFamilies` edit is needed.

First flagged by the scheduled Fix Drift run 50453605245 (2026-12-18,
10:19 PM PST) and routed to needs-human PR #773.
