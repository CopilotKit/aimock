# New / unclassified model family: gemini-nano-banana-3

Provider: gemini
Detected: 2026-12-09
Status: RESOLVED — decision recorded below and applied to the registry

This model family appeared in a live /models listing but matches no classification rule (include, exclude, -preview, gemma). drift-sync never silently classifies a new family.

## Decision

<!-- drift-sync never auto-classifies a new family. A HUMAN decides by
     setting the Decision line. drift-sync reads this note only while the
     family is still unclassified; once the registry classifies it, the
     note is a record, not an instruction. -->

Decision: EXCLUDE (applied — excludeFamilies.gemini in
`src/__tests__/drift/model-registry.ts`, the recorded Gemini /models wave in
`src/__tests__/drift/models.drift.ts`, and the `excludeFamilies.gemini`
re-pin in `src/__tests__/drift/logic-pin.test.ts`).

Rationale: wrong modality. Google's model card describes it as "Google's
image generation and editing model with native alpha transparency, layer
decomposition, and object segmentation". It takes Text, Image and Video and
outputs **Image and Text**. Function calling and structured outputs are
unsupported. Exclusion follows `gemini-nano-banana-2.1`, the previous Nano
Banana release, which outputs Image and Text too. It is not a voice/audio
family, so no knownVoiceModelFamilies edit is needed.

Source: [official model card](https://aistudio.google.com/docs/models/gemini-nano-banana-3),
updated December 2026, checked 2026-12-10.

First flagged by the scheduled Drift Tests run 48485268856 (red on
2026-12-08 and 2026-12-09) and routed to needs-human PR #685.
