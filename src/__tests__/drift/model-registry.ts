/**
 * Per-provider model-family REGISTRY for text-generation drift detection.
 *
 * Side-effect-free data module (no `describe`/`beforeAll`, like `voice-models.ts`)
 * so both the live drift check (`models.drift.ts`) and its unit test can import
 * the same seed data without transitively registering a drift suite.
 *
 * The drift check works by NORMALIZED FAMILY, not raw id: a provider's live
 * `GET /models` list is normalized through `normalizeModelFamily(id, provider)`
 * and each resulting family is subtracted against `include ∪ exclude`. Anything
 * left over is an UNCLASSIFIED family — the drift signal. (The subtract/delta
 * itself is `models.drift.ts`'s job; this module only owns the seed sets.)
 *
 * Two curated sets per provider, both keyed by the NORMALIZED family:
 *
 *   - `include` — families aimock actually MOCKS. Derived from the model ids
 *     aimock's conformance tests, README, and fixtures reference (chat / text
 *     completion families). A live family that normalizes into this set is known
 *     and generates no drift. Seeds are already family keys, so dated snapshots
 *     of an included family (`gpt-4o-2024-08-06` → `gpt-4o`) collapse onto them.
 *
 *   - `exclude` — families we deliberately DO NOT treat as text-generation drift:
 *     retired/legacy ids, preview-only ids, and non-text families (embeddings,
 *     image, tts/audio/transcribe voice families). OpenAI voice families are
 *     also watched by the OpenAI realtime canary (`ws-realtime.drift.ts`, which
 *     checks the OpenAI listing against `voice-models.ts`'s
 *     `knownVoiceModelFamilies`). No voice canary watches Gemini voice/tts ids:
 *     the realtime canary never reads the Gemini listing, and the Gemini Live
 *     leg (`ws-gemini-live.drift.ts`) only picks a `bidiGenerateContent` model
 *     to exercise the Live protocol shape — it never classifies families. A
 *     live family in this set is expected and generates no drift.
 *
 * A family MUST NOT appear in both `include` and `exclude` for the same provider
 * (asserted in the unit test) — the two sets partition the "already classified"
 * space; their union is what the drift check subtracts.
 *
 * `NON_MODEL_TOKENS` is a provider-agnostic allowlist of aimock "provider mode"
 * names — internal routing names that reuse a real upstream API key but are NOT
 * model ids any provider's `/models` endpoint exposes (e.g. `gemini-interactions`
 * reuses the Gemini upstream key). The README documents them, so a greedy source
 * scrape or a builder cross-check would otherwise treat them as unknown model
 * ids and flag guaranteed false positives. They live here so both the drift
 * check and the builder cross-check (B4.3) exclude the exact same tokens.
 *
 * Every set is built THROUGH `normalizeModelFamily` so membership tests are
 * normalization-consistent and the seeds are provably idempotent (a seed carrying
 * a stray dated/build suffix would silently normalize to a different key — the
 * `.map(normalize)` makes that impossible).
 */

import { normalizeModelFamily } from "./model-family.js";

type Provider = "openai" | "anthropic" | "gemini";

/** Build a family Set for a provider, seeding each entry through the normalizer. */
function familySet(provider: Provider, families: string[]): Set<string> {
  return new Set(families.map((f) => normalizeModelFamily(f, provider)));
}

/**
 * Families aimock MOCKS, per provider. These are the canonical text-generation
 * family keys referenced by aimock's conformance tests, README, and fixtures.
 * Dated/versioned variants normalize onto these (e.g. `gpt-4o-2024-08-06` →
 * `gpt-4o`, `claude-3-5-sonnet-20241022` → `claude-3-5-sonnet`).
 */
export const includeFamilies: Record<Provider, Set<string>> = {
  openai: familySet("openai", [
    // Chat / completion families
    "gpt-3.5-turbo",
    "gpt-4",
    "gpt-4-turbo",
    "gpt-4o",
    "gpt-4o-mini",
    "gpt-4.1",
    "gpt-4.1-mini",
    "gpt-4.1-nano",
    "gpt-5",
    "gpt-5-mini",
    // gpt-5 tier: additional sizes + chat surfaces
    "gpt-5-nano",
    "gpt-5-pro",
    "gpt-5-chat-latest",
    // gpt-5.x point releases (text chat)
    "gpt-5.1",
    "gpt-5.1-chat-latest",
    "gpt-5.2",
    "gpt-5.2-pro",
    "gpt-5.2-chat-latest",
    "gpt-5.3-chat-latest",
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5.4-nano",
    "gpt-5.4-pro",
    "gpt-5.5",
    "gpt-5.5-pro",
    // gpt-5.6 named variants (text chat)
    "gpt-5.6-luna",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    // gpt-6 named variant (text chat), first listed 2026-08-27. Classified on a
    // DECLARED-CAPABILITY probe, not on the name — "astra" carries no modality
    // signal, and the /v1/models listing exposes no capability field either,
    // so shape alone could not decide this. A minimal
    // /v1/chat/completions call returns 200 with `finish_reason: "stop"` and a
    // real assistant turn, byte-for-byte the same shape the already-included
    // `gpt-5.6-luna` returns; the negative control `whisper-1` is refused on the
    // same endpoint with "This is not a chat model". So it is plain text chat,
    // the surface aimock mocks.
    //
    // Decision: INCLUDE, recorded in
    // drift-proposals/openai-gpt-6-astra-new-family.md.
    "gpt-6-astra",
    // gpt-6 named variants (text chat), first listed 2026-09-23 (drift run
    // 35827604040). The gpt-6 generation of the already-included
    // `gpt-5.6-luna` / `gpt-5.6-sol`, and siblings of the probe-verified
    // `gpt-6-astra` above. No name token places them in an excluded cluster
    // (image / audio / realtime / transcribe / tts / search).
    //
    // First classified by lineage on 2026-09-23 (no probe then). Confirmed by
    // a LIVE PROBE on 2026-10-05: /v1/models exposes no capability field
    // (`GET /v1/models/<id>` returns only `id` / `object` / `created` /
    // `owned_by` / `shutdown_date: null`), so the probe is the evidence. A
    // minimal /v1/chat/completions call to each id returned 200,
    // `object: "chat.completion"`, `finish_reason: "stop"` and a real
    // assistant text turn — the same shape `gpt-6-astra` returned.
    //
    // Decision: INCLUDE, recorded in
    // drift-proposals/openai-gpt-6-luna-new-family.md and
    // drift-proposals/openai-gpt-6-sol-new-family.md.
    "gpt-6-luna",
    "gpt-6-sol",
    // gpt-6.1 point release of the included `gpt-6-sol`, first listed
    // 2026-09-30 (drift run 36677279980; `created: 1790552874`). The normalizer
    // keeps the `.1` version token, so it is its own family, separate from
    // `gpt-6-sol`, and must be enumerated.
    //
    // Classified on a LIVE PROBE, not on lineage alone. /v1/models exposes no
    // capability field (`id` / `object` / `created` / `owned_by` /
    // `shutdown_date` only), so the probe is the evidence: a minimal
    // /v1/chat/completions call with `model: "gpt-6.1-sol"` returned 200,
    // `object: "chat.completion"`, `finish_reason: "stop"` and a real assistant
    // text turn (2026-10-02). No name token places it in an excluded cluster.
    //
    // Decision: INCLUDE, recorded in
    // drift-proposals/openai-gpt-6.1-sol-new-family.md.
    "gpt-6.1-sol",
    // gpt-6.1 point release of the included `gpt-5.6-terra` line, sibling of
    // `gpt-6.1-sol` above. First listed by drift run 40422235776 (2026-10-26;
    // `created: 1791908780`). The normalizer keeps the `.1` version token, so
    // it is its own family and must be enumerated.
    //
    // Classified on a LIVE PROBE (2026-10-26), not on lineage alone.
    // `GET /v1/models/gpt-6.1-terra` returns only `id` / `object` / `created` /
    // `owned_by: "system"` / `shutdown_date: null`, the same shape as
    // `gpt-6.1-sol`. A minimal /v1/chat/completions call returned 200,
    // `object: "chat.completion"`, `finish_reason: "stop"` and a real assistant
    // text turn, the same shape `gpt-6.1-sol` returned. No name token places it
    // in an excluded cluster, and it is not a voice/audio family, so no
    // knownVoiceModelFamilies pairing.
    //
    // Decision: INCLUDE, recorded in
    // drift-proposals/openai-gpt-6.1-terra-new-family.md.
    "gpt-6.1-terra",
    // gpt-6.2 point releases of the included `gpt-6-astra` and `gpt-6.1-sol`
    // lines. Both were first flagged by Drift Tests run 44249205468
    // (2026-11-17, 10:09 PM PST) and routed to needs-human PR #625. The
    // normalizer keeps the `.2` version token, so each is its own family and
    // must be enumerated.
    //
    // Classified on a LIVE PROBE (2026-11-20, drift-live-pr run 44799305557),
    // not on lineage alone. `GET /v1/models/<id>` returns only `id` / `object` /
    // `created` / `owned_by: "system"` / `shutdown_date: null`, the same shape
    // as `gpt-6.1-sol`. A minimal /v1/chat/completions call to each returned
    // 200, `object: "chat.completion"`, `finish_reason: "stop"` and a real
    // assistant text turn, and /v1/responses returned 200, `status:
    // "completed"` with an `output_text` part: the same shape `gpt-6.1-sol`
    // returned in the same run. No name token places them in an excluded
    // cluster, and they are not voice/audio families, so no
    // knownVoiceModelFamilies pairing.
    //
    // Decision: INCLUDE, recorded in
    // drift-proposals/openai-gpt-6.2-astra-new-family.md and
    // drift-proposals/openai-gpt-6.2-sol-new-family.md.
    "gpt-6.2-astra",
    "gpt-6.2-sol",
    // `-healthcare` variants of the included gpt-6.x lines. All four were first
    // flagged by Drift Tests run 45558538056 (2026-11-24, 10:09 PM PST) and
    // routed to needs-human PR #635. The normalizer keeps the `-healthcare`
    // token, so each is its own family and must be enumerated.
    //
    // Classified on a LIVE PROBE (2026-11-25, drift-live-pr run 45572123355),
    // not on the name. Each listing entry and `GET /v1/models/<id>` returns only
    // `id` / `object` / `created` / `owned_by: "system"` / `shutdown_date: null`,
    // the same shape as `gpt-6.2-sol`, with no preview or early-access marker.
    // A minimal /v1/chat/completions call to each returned 200,
    // `object: "chat.completion"`, `finish_reason: "stop"` and a real assistant
    // text turn, and /v1/responses returned 200, `status: "completed"` with an
    // `output_text` part: the same shape the control `gpt-6.2-sol` returned in
    // the same run. The response `model` field echoes the base line (for
    // example `gpt-6-astra`). Not voice/audio families, so no
    // knownVoiceModelFamilies pairing.
    //
    // Decision: INCLUDE, recorded in
    // drift-proposals/openai-gpt-6-astra-healthcare-new-family.md,
    // drift-proposals/openai-gpt-6.1-sol-healthcare-new-family.md,
    // drift-proposals/openai-gpt-6.2-astra-healthcare-new-family.md and
    // drift-proposals/openai-gpt-6.2-sol-healthcare-new-family.md.
    "gpt-6-astra-healthcare",
    "gpt-6.1-sol-healthcare",
    "gpt-6.2-astra-healthcare",
    "gpt-6.2-sol-healthcare",
    // The 2026-12-12 wave: the gpt-6.3-astra point release (6 -> 6.2 -> 6.3) and
    // three more `-healthcare` variants. All four were first flagged by Drift
    // Tests run 48940034673 (2026-12-11, 10:09 PM PST) and routed to
    // needs-human PR #707. The normalizer keeps the `-healthcare` token and the
    // point-release number, so each is its own family and must be enumerated.
    //
    // Classified on a LIVE PROBE (2026-12-12, 9:09 PM PST, drift-live-pr run
    // 49069930838), not on the name. Each listing entry and
    // `GET /v1/models/<id>` returns only `id` / `object` / `created` /
    // `owned_by: "system"` / `shutdown_date: null`, the same shape as
    // `gpt-6.2-astra`, with no preview or early-access marker. A minimal
    // /v1/chat/completions call to each returned 200, `object: "chat.completion"`,
    // `finish_reason: "stop"` and a real assistant text turn, and /v1/responses
    // returned 200, `status: "completed"` with an `output_text` part: the same
    // shape the control `gpt-6.2-astra` returned in the same run. The response
    // `model` field of each `-healthcare` id echoes its base line (for example
    // `gpt-6-luna`). Not voice/audio families, so no knownVoiceModelFamilies
    // pairing.
    //
    // Decision: INCLUDE, recorded in
    // drift-proposals/openai-gpt-6.3-astra-new-family.md,
    // drift-proposals/openai-gpt-6-luna-healthcare-new-family.md,
    // drift-proposals/openai-gpt-6.1-terra-healthcare-new-family.md and
    // drift-proposals/openai-gpt-6.3-astra-healthcare-new-family.md.
    "gpt-6.3-astra",
    "gpt-6-luna-healthcare",
    "gpt-6.1-terra-healthcare",
    "gpt-6.3-astra-healthcare",
    // Codex line (coding chat; text output)
    "gpt-5-codex",
    "gpt-5.1-codex",
    "gpt-5.1-codex-max",
    "gpt-5.1-codex-mini",
    "gpt-5.2-codex",
    "gpt-5.3-codex",
    // o-series reasoning (text)
    "o1",
    "o1-pro",
    "o3",
    "o3-mini",
    "o3-pro",
    "o4-mini",
  ]),
  anthropic: familySet("anthropic", [
    // Claude 3 / 3.5 / 3.7 families
    "claude-3-opus",
    "claude-3-sonnet",
    "claude-3-haiku",
    "claude-3-5-sonnet",
    "claude-3-5-haiku",
    "claude-3-7-sonnet",
    // Claude 4 families
    "claude-opus-4",
    "claude-sonnet-4",
    "claude-haiku-4",
    // Claude 4.x point releases (text chat)
    "claude-haiku-4-5",
    "claude-opus-4-1",
    "claude-opus-4-5",
    "claude-opus-4-6",
    "claude-opus-4-7",
    "claude-opus-4-8",
    "claude-sonnet-4-5",
    "claude-sonnet-4-6",
    // Claude 5 families (text chat)
    "claude-opus-5",
    "claude-sonnet-5",
    // claude-fable-5 is included ahead of a recorded fixture (intended — mirrors
    // the forward-looking rationale for the exclude-by-rule patterns below,
    // PREVIEW_FAMILY / GEMMA_FAMILY).
    "claude-fable-5",
    // Point release of the already-included `claude-fable-5`, exactly as
    // `claude-opus-4-1` is of `claude-opus-4` — `display_name: "Claude Fable
    // 5.1"`, `created_at: 2026-08-28`, against Fable 5's 2026-06-07.
    //
    // Classified 2026-09-08 on a live /v1/messages probe: a minimal call
    // returned 200 with `stop_reason: "end_turn"` and a real assistant turn.
    // As of 2026-10-05 its /v1/models entry carries a `capabilities` object
    // that does not list generation methods.
    //
    // Decision: INCLUDE, recorded in
    // drift-proposals/anthropic-claude-fable-5-1-new-family.md.
    "claude-fable-5-1",
    // Claude Fable 5.2, first listed 2026-11-10 (Fix Drift run 42768106181,
    // routed to needs-human PR #602). Point release of the already-included
    // `claude-fable-5`, as `claude-fable-5-1` is. `claude-fable-5` is a strict
    // prefix of it, so it must be enumerated; the negative controls in
    // text-drift.test.ts prove a further point release is still reported.
    //
    // Classified by LINEAGE and a maintainer decision, NOT by a live probe: no
    // probe was run. Not a voice/audio family, so no knownVoiceModelFamilies
    // pairing.
    //
    // Decision: INCLUDE, recorded in
    // drift-proposals/anthropic-claude-fable-5-2-new-family.md.
    "claude-fable-5-2",
    // Claude Opus 5.5, first listed 2026-09-23 (drift run 35827604040). Point
    // release of the already-included `claude-opus-5`, exactly as
    // `claude-opus-4-5` is of `claude-opus-4`. Every Claude family on
    // Anthropic's listing is text chat on /v1/messages; the only anthropic
    // excludes are retired ids.
    //
    // First classified by lineage on 2026-09-23 (no probe then). Confirmed by
    // a LIVE PROBE on 2026-10-05: `GET /v1/models/claude-opus-5-5` returned
    // 200 with `display_name: "Claude Opus 5.5"`, `line: "opus"` and
    // `created_at: 2026-09-21` as top-level fields, plus a `capabilities`
    // object declaring image_input / pdf_input / structured_outputs /
    // thinking (adaptive) / batch / citations, among others, as supported. A
    // minimal /v1/messages call returned 200, `stop_reason: "end_turn"` and a
    // real text content block.
    //
    // Decision: INCLUDE, recorded in
    // drift-proposals/anthropic-claude-opus-5-5-new-family.md.
    "claude-opus-5-5",
    // Claude Sonnet 5.5, first listed 2026-09-29 (drift run 36530084241). Point
    // release of the already-included `claude-sonnet-5`, exactly as
    // `claude-sonnet-4-5` is of `claude-sonnet-4`.
    //
    // Classified by a LIVE PROBE on 2026-10-02: a minimal /v1/messages call
    // returned 200, `stop_reason: "end_turn"` and a real text content block.
    // Its /v1/models entry carries `display_name: "Claude Sonnet 5.5"`,
    // `line: "sonnet"` and `created_at: 2026-09-28` as top-level fields, plus a
    // `capabilities` object declaring image_input / pdf_input /
    // structured_outputs / thinking (adaptive) / batch / citations as
    // supported.
    //
    // Decision: INCLUDE, recorded in
    // drift-proposals/anthropic-claude-sonnet-5-5-new-family.md.
    "claude-sonnet-5-5",
    // Claude Haiku 5.5, first listed 2026-10-08 (drift run 37738956337). Point
    // release of the Haiku line after the already-included `claude-haiku-4-5`,
    // as `claude-opus-5-5` and `claude-sonnet-5-5` are of theirs. There is no
    // `claude-haiku-5` family, so it is not a prefix of any included key and
    // must be enumerated.
    //
    // Classified by LINEAGE plus Anthropic's official models overview
    // (platform.claude.com/docs/en/docs/about-claude/models/overview, fetched
    // 2026-10-09), NOT by a live probe: no probe was run. The overview lists it
    // as a current model, API id `claude-haiku-5-5`, text and image input, text
    // output, tool use, adaptive thinking, retirement not sooner than
    // 2027-10-07. Not a voice/audio family, so no knownVoiceModelFamilies
    // pairing.
    //
    // Decision: INCLUDE, recorded in
    // drift-proposals/anthropic-claude-haiku-5-5-new-family.md.
    "claude-haiku-5-5",
    // Claude Opus 5.6 and Claude Sonnet 5.6, first listed 2026-12-22 (Fix
    // Drift run 50989557553, routed to needs-human PR #796). Point releases
    // of the already-included `claude-opus-5` / `claude-sonnet-5`, as
    // `claude-opus-5-5` and `claude-sonnet-5-5` are. Each `-5` family is a
    // strict prefix of its `-5-6` release, so both must be enumerated.
    //
    // Classified by LINEAGE and a maintainer decision, NOT by a live probe: no
    // probe was run. Text chat on /v1/messages; not voice/audio families, so
    // no knownVoiceModelFamilies pairing.
    //
    // Decision: INCLUDE, recorded in
    // drift-proposals/anthropic-claude-opus-5-6-new-family.md and
    // drift-proposals/anthropic-claude-sonnet-5-6-new-family.md.
    "claude-opus-5-6",
    "claude-sonnet-5-6",
  ]),
  gemini: familySet("gemini", [
    // Gemini 2.0 / 2.5 text families
    "gemini-2.0-flash",
    "gemini-2.5-flash",
    "gemini-2.5-pro",
    // Additional stable flash/pro tiers (text)
    "gemini-2.0-flash-lite",
    "gemini-2.5-flash-lite",
    "gemini-3.1-flash-lite",
    "gemini-3.5-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.6-flash",
    "gemini-3.7-flash",
    // Stable GA text tier. Google's live /models entry declares
    // `supportedGenerationMethods: [generateContent, countTokens,
    // createCachedContent, batchGenerateContent]` — set-identical to the
    // already-included `gemini-3.7-flash`, `gemini-3.6-flash`, `gemini-3.5-flash`
    // — with `displayName: "Gemini 3.8 Flash"` and no preview, experimental,
    // confidential or EAP marker. No `bidiGenerateContent` (not a Live /
    // native-audio surface), no `embedContent`, no `predict`. Next release in the
    // flash line aimock already mocks at 3.5 through 3.7.
    //
    // Decision: INCLUDE, recorded in
    // drift-proposals/gemini-gemini-3.8-flash-new-family.md.
    "gemini-3.8-flash",
    // Gemini 4 Argon, first listed 2026-10-14 (drift run 38523200980). A named
    // variant of a new generation, so "argon" carries no modality signal and it
    // is classified on the live listing plus a LIVE PROBE, not on the name (the
    // `gpt-6-astra` precedent).
    //
    // Listing (2026-10-20): `displayName` and `description` both "Gemini 4
    // Argon", with no preview, experimental, confidential or EAP marker;
    // `supportedGenerationMethods: [generateContent, countTokens,
    // batchGenerateContent]`; `inputTokenLimit: 1048576`; `thinking: true`. No
    // `bidiGenerateContent`, `embedContent` or `predict`. A plain text
    // generateContent call returned 200 with a text part, `finishReason: "STOP"`
    // and `candidatesTokensDetails` `modality: "TEXT"`, the same shape as the
    // included `gemini-3.8-flash` probed in the same run. That is the text
    // surface aimock mocks. Not a voice/audio family, so no
    // knownVoiceModelFamilies pairing.
    //
    // Decision: INCLUDE, recorded in
    // drift-proposals/gemini-gemini-4-argon-new-family.md.
    "gemini-4-argon",
    // Gemini 4 Hydrogen, first listed 2026-11-13 (Drift Tests run 43376684576,
    // routed to needs-human PR #616). Google calls it a short-term GA release
    // with no allowlist. Classified on the live listing plus a LIVE PROBE, not
    // on the name, exactly as its sibling `gemini-4-argon`.
    //
    // Listing (2026-11-13): `displayName` and `description` both "Gemini 4
    // Hydrogen", with no preview, experimental, confidential or EAP marker;
    // `supportedGenerationMethods: [generateContent, countTokens,
    // batchGenerateContent]` (set-identical to `gemini-4-argon`);
    // `inputTokenLimit: 1048576`; `thinking: true`. No `bidiGenerateContent`,
    // `embedContent` or `predict`. A plain text generateContent call returned
    // 200 with a text part, `finishReason: "STOP"` and `candidatesTokensDetails`
    // `modality: "TEXT"`, the same shape as `gemini-4-argon` probed in the same
    // run. Not a voice/audio family, so no knownVoiceModelFamilies pairing.
    //
    // Decision: INCLUDE, recorded in
    // drift-proposals/gemini-gemini-4-hydrogen-new-family.md.
    "gemini-4-hydrogen",
    // Gemini 4 Neon, first flagged 2026-11-18 (Drift Tests run 44470085876,
    // routed to needs-human PR #625). Classified on the live listing plus a
    // LIVE PROBE, not on the name, exactly as its siblings `gemini-4-argon` and
    // `gemini-4-hydrogen`.
    //
    // Listing (2026-11-20): `displayName` and `description` both "Gemini 4
    // Neon", with no preview, experimental, confidential or EAP marker;
    // `supportedGenerationMethods: [generateContent, countTokens,
    // batchGenerateContent]` (set-identical to `gemini-4-hydrogen`);
    // `inputTokenLimit: 1048576`; `thinking: true`. No `bidiGenerateContent`,
    // `embedContent` or `predict`. A plain text generateContent call returned
    // 200 with a text part, `finishReason: "STOP"` and `candidatesTokensDetails`
    // `modality: "TEXT"`, the same shape as `gemini-4-hydrogen` probed in the
    // same run (drift-live-pr run 44799305557). Not a voice/audio family, so no
    // knownVoiceModelFamilies pairing.
    //
    // Decision: INCLUDE, recorded in
    // drift-proposals/gemini-gemini-4-neon-new-family.md.
    "gemini-4-neon",
    // Gemini Helium, GA 2026-12-18 (Google changelog: "Gemini Helium
    // (`gemini-helium`) generally available", the migration target for Gemini
    // Hydrogen; model card: output Text, Live API not supported). First flagged
    // by drift-sync run 50453605245 (2026-12-18, 10:19 PM PST) and routed to
    // needs-human PR #773, together with `gemini-4-helium`. Both ids are listed;
    // they are two normalized families, so both are enumerated.
    //
    // Classified on the live listing plus a LIVE PROBE (drift-live-pr run
    // 50458519257, 2026-12-18, 11:17 PM PST), not on the name. Both entries:
    // `supportedGenerationMethods: [generateContent, countTokens,
    // batchGenerateContent]` (set-identical to `gemini-4-hydrogen`),
    // `inputTokenLimit: 1048576`, `thinking: true`, no preview / EAP marker, no
    // `bidiGenerateContent`, `embedContent` or `predict`. A plain text
    // generateContent call to each returned 200 with a text part,
    // `finishReason: "STOP"` and `modality: "TEXT"`, the same shape as
    // `gemini-4-hydrogen` in the same run. `gemini-4-helium` answers with
    // `modelVersion: "gemini-helium"`: it is the Gemini-4-named alias of the
    // same model, so it gets the same classification. Not a voice/audio family,
    // so no knownVoiceModelFamilies pairing.
    //
    // Decision: INCLUDE, recorded in
    // drift-proposals/gemini-gemini-helium-new-family.md and
    // drift-proposals/gemini-gemini-4-helium-new-family.md.
    "gemini-helium",
    "gemini-4-helium",
  ]),
};

/**
 * Families we deliberately DO NOT count as text-generation drift, per provider:
 * retired/legacy ids, preview-only ids, and non-text families (embeddings,
 * image, voice/audio/tts/transcribe). OpenAI voice families are also watched by
 * the OpenAI realtime canary (`ws-realtime.drift.ts`, against `voice-models.ts`'s
 * `knownVoiceModelFamilies`). A live family here is expected, not drift.
 */
export const excludeFamilies: Record<Provider, Set<string>> = {
  openai: familySet("openai", [
    // Retired / legacy chat + base-completion
    "gpt-3",
    "gpt-3.5",
    "gpt-3.5-turbo-16k",
    "gpt-3.5-turbo-instruct",
    "babbage",
    "davinci",
    // Embeddings (non-text-generation)
    "text-embedding-3-small",
    "text-embedding-3-large",
    "text-embedding-ada-002",
    // Image models
    "dall-e-2",
    "dall-e-3",
    "gpt-image-1",
    "gpt-image-1-mini",
    "gpt-image-1.5",
    "gpt-image-2",
    // 2026-09-10 image line. `gpt-image-2.5-flare` / `gpt-image-2.5-sunburst`
    // are image-generation models on the same lineage as the already-excluded
    // `gpt-image-2` — they serve /v1/images/generations, not
    // /v1/chat/completions, so they are wrong-modality here and are NOT
    // text-generation drift. Same treatment as every other gpt-image-* family.
    "gpt-image-2.5-flare",
    "gpt-image-2.5-sunburst",
    // 2026-11-04 image line (Drift Tests run 41978509138): the 2.6 point
    // release of the same flare/sunburst pair. Image generation, not chat.
    "gpt-image-2.6-flare",
    "gpt-image-2.6-sunburst",
    "chatgpt-image-latest",
    // Bare chat alias — a moving alias (not a stable mocked family); matches the
    // *-latest exclude policy (chatgpt-image-latest, omni-moderation-latest, etc.)
    "chat-latest",
    // Video generation (non-text)
    "sora-2",
    "sora-2-pro",
    // Moderation classifier (non-text-generation)
    "omni-moderation",
    "omni-moderation-latest",
    // Deep-research / search specialty surfaces (text output, not plain chat).
    // Enumerated because they carry no trailing `-preview` (see PREVIEW_FAMILY).
    "o3-deep-research",
    "o4-mini-deep-research",
    "gpt-5-search-api",
    // Voice / audio / tts / transcribe — classified here; also watched by the
    // OpenAI realtime canary (ws-realtime.drift.ts)
    "tts-1",
    "tts-1-hd",
    "whisper-1",
    "gpt-audio",
    "gpt-audio-mini",
    "gpt-audio-1.5",
    "gpt-4o-mini-tts",
    "gpt-4o-transcribe",
    "gpt-4o-mini-transcribe",
    "gpt-4o-transcribe-diarize",
    // Transcription line OpenAI shipped on 2026-07-28 and the daily drift run
    // first observed on 2026-07-29 (that later date is the `Detected:` stamp in
    // the notes under drift-proposals/ — two dates for two different events, not
    // a disagreement).
    //
    // On OpenAI's API both are audio→text transcription surfaces and neither
    // answers on /v1/chat/completions, so neither can ever be text-generation
    // drift. Membership here is a CLASSIFICATION for the `/models` listing check
    // in models.drift.ts and nothing more: it says the family is accounted for,
    // not which endpoints aimock implements for it. What aimock serves is
    // ws-realtime.ts's and the audio handlers' business and moves independently.
    //
    // Decision: EXCLUDE, recorded in
    // drift-proposals/openai-gpt-transcribe-new-family.md and
    // drift-proposals/openai-gpt-live-transcribe-new-family.md (PR #343).
    "gpt-transcribe",
    "gpt-live-transcribe",
    "gpt-realtime",
    "gpt-realtime-mini",
    "gpt-realtime-2",
    "gpt-realtime-2.1",
    "gpt-realtime-2.1-mini",
    "gpt-realtime-1.5",
    "gpt-realtime-translate",
    "gpt-realtime-whisper",
    // 2026-09-10 full-duplex voice line. `gpt-live-1` is OpenAI's GPT-Live-1,
    // a voice model on the NEW `/v1/live/sessions` endpoint — a SIBLING of the
    // Realtime API, not a successor (its model page marks Realtime "Not
    // supported"). It never answers on /v1/chat/completions, so it can never be
    // text-generation drift, and aimock implements no `/v1/live` surface at all.
    // Membership here is a CLASSIFICATION for the `/models` listing check only —
    // it says the family is accounted for, NOT that aimock mocks it (same
    // reading as the gpt-transcribe / gpt-live-transcribe block above).
    //
    // PAIRED ENTRY: `gpt-live-1` is ALSO in `knownVoiceModelFamilies`
    // (voice-models.ts). The two sets are deliberately DISJOINT surfaces — this
    // one silences the `/models` classification check in models.drift.ts, that
    // one silences the realtime canary in ws-realtime.drift.ts — so a VOICE
    // family needs the entry in BOTH or the half it is missing from stays red.
    // Same pairing as the gpt-transcribe / gpt-live-transcribe block above
    // (936b59c: "the two sets are deliberately disjoint surfaces, so both need
    // the entry").
    //
    // Decision: EXCLUDE, recorded in
    // drift-proposals/openai-gpt-live-1-new-family.md.
    "gpt-live-1",
    // Point release of the same full-duplex voice line (`created` 2026-11-17),
    // first flagged by Drift Tests run 44685766665 (2026-11-19, 10:09 PM PST) and
    // routed to needs-human PR #625. The normalizer keeps the `.1` version
    // token, so it does not collapse onto `gpt-live-1` and must be enumerated.
    // `GET /v1/models/gpt-live-1.1` returns the bare `id` / `object` /
    // `created` / `owned_by: "system"` / `shutdown_date: null` shape. Same
    // reading as `gpt-live-1` above: a classification for the `/models`
    // listing only, not a claim that aimock mocks it.
    //
    // PAIRED ENTRY: also in `knownVoiceModelFamilies` (voice-models.ts), for the
    // same disjoint-surface reason as `gpt-live-1`.
    //
    // Decision: EXCLUDE, recorded in
    // drift-proposals/openai-gpt-live-1.1-new-family.md.
    "gpt-live-1.1",
    // Next point release of the same full-duplex voice line, first flagged by
    // drift-sync run 50453605245 (2026-12-18, 10:19 PM PST) and routed to
    // needs-human PR #773. The normalizer keeps the `.2` version token, so it
    // does not collapse onto `gpt-live-1` / `gpt-live-1.1` and must be
    // enumerated. Provider model card (developers.openai.com, 2026-12-18):
    // "Full-duplex voice model with live video input"; input audio/text/video,
    // output audio/text; the only supported endpoint is `v1/live/sessions`.
    // Same reading as `gpt-live-1` above: a classification for the `/models`
    // listing only, not a claim that aimock mocks it.
    //
    // PAIRED ENTRY: also in `knownVoiceModelFamilies` (voice-models.ts), for the
    // same disjoint-surface reason as `gpt-live-1`.
    //
    // Decision: EXCLUDE, recorded in
    // drift-proposals/openai-gpt-live-1.2-new-family.md.
    "gpt-live-1.2",
    // Pre-GA `-alpha` codenames. The Drift Tests run on 2026-10-18 (run
    // 39103216353) saw all three on the live listing. By the next run they were
    // gone, and on 2026-10-20 `GET /v1/models/<id>` and /v1/chat/completions
    // return 404 `model_not_found` for each. The id itself declares the
    // pre-GA status, the same policy PREVIEW_FAMILY applies to `-preview` and
    // the `-eap` entry under excludeFamilies.gemini applies to early access:
    // aimock does not mock pre-GA surfaces. No rule matches `-alpha`, so they
    // are enumerated. This also keeps the canary quiet if they are listed
    // again. Not voice families, so no knownVoiceModelFamilies pairing.
    //
    // Decision: EXCLUDE, recorded in
    // drift-proposals/openai-aurora-{blue,green,red}-alpha-new-family.md.
    "aurora-blue-alpha",
    "aurora-green-alpha",
    "aurora-red-alpha",
    // NOTE: `-preview` families (gpt-4o-realtime-preview,
    // gpt-4o-mini-realtime-preview, gpt-4o-search-preview,
    // gpt-4o-mini-search-preview, computer-use-preview, …) are auto-excluded by
    // the PREVIEW_FAMILY rule (see isClassifiedFamily below) — no enumeration.
  ]),
  anthropic: familySet("anthropic", [
    // Retired / legacy Claude ids
    "claude-v3",
    "claude-2",
    "claude-instant-1",
  ]),
  gemini: familySet("gemini", [
    // Retired / legacy specialty
    "gemini-pro",
    "aqa",
    // Gemini 1.5 retired upstream 2026-07 (absent from the live /models listing)
    // but aimock still mocks it for clients pinned to older SDKs, and
    // `isReasoningModel()` must keep answering false for it (model-utils.ts's
    // NONREASONING_FAMILIES). Same treatment as gemini-pro above: still
    // referenced + still mocked, just not counted as text-generation drift.
    // Decision + rationale: commit a3dc250 (the drift-proposals/ notes it
    // resolved are gone — they carried no content beyond that commit message).
    "gemini-1.5-pro",
    "gemini-1.5-flash",
    // Embeddings (non-text-generation)
    "text-embedding-004",
    "gemini-embedding",
    "gemini-embedding-2",
    // Image-generation models (outside text-generation drift scope)
    "gemini-2.5-flash-image",
    "gemini-3-pro-image",
    "gemini-3.1-flash-image",
    "gemini-3.1-flash-lite-image",
    // Flash Image successor; outputs Image AND Text (provider card, 2026-10-06).
    // https://ai.google.dev/gemini-api/docs/models/gemini-nano-banana-2.1
    "gemini-nano-banana-2.1",
    // Image generation and editing; outputs Image AND Text (provider card,
    // December 2026). First listed in Drift Tests run 48485268856.
    // https://aistudio.google.com/docs/models/gemini-nano-banana-3
    "gemini-nano-banana-3",
    "imagen-4.0-fast-generate",
    "imagen-4.0-generate",
    "imagen-4.0-ultra-generate",
    // Audio / native-audio (voice, not text)
    "gemini-2.5-flash-native-audio-latest",
    // NOTE: the open-weight Gemma line (`gemma-4-26b-a4b-it`, `gemma-4-31b-it`,
    // and any future variant) is auto-excluded by the GEMMA_FAMILY rule (see
    // isClassifiedFamily below) — no enumeration. Gemma is open-weight, not
    // mocked on the Gemini surface, so it is out of scope; reversible by future
    // explicit handling if a Gemma fixture is ever added.
    // Moving aliases (not families aimock commits to as stable text surfaces)
    "gemini-flash-latest",
    "gemini-flash-lite-latest",
    "gemini-pro-latest",
    // Interior `-preview-<word>` specialty suffixes the PREVIEW_FAMILY rule does
    // NOT match (it only matches trailing `-preview` / `-preview-<digits>`).
    // Enumerated so their category (tts / custom-tools) stays documented.
    "gemini-2.5-flash-preview-tts",
    "gemini-2.5-pro-preview-tts",
    "gemini-3.1-pro-preview-customtools",
    // Experimental / thinking (kept explicit — historic `-exp`, not `-preview`)
    "gemini-2.0-flash-exp",
    "gemini-2.0-flash-thinking-exp",
    // Live/full-duplex voice — a voice surface, not text; classified only here
    "gemini-live",
    // The Gemini 3.5 Transcribe line, GA 2026-08-26, first observed by the daily
    // /models canary on 2026-08-27 (that later date is the `Detected:` stamp in
    // the notes under drift-proposals/ — two dates for two events, not a
    // disagreement). Two ids ship as ONE model on TWO surfaces, and they are two
    // distinct normalized families, so both are enumerated.
    //
    // Classified on DECLARED CAPABILITY, not on the "transcribe" substring.
    // Google's model card gives both the same signature — input `Audio (up to
    // 1 hour)`, output `Text, Word annotations` — i.e. speech->text only. They
    // emit no chat completion of their own; the text they return is a
    // transcript of the caller's audio. That is a voice/audio surface, exactly
    // like `gemini-live` above (and, as with it, classified only here — the
    // realtime canary reads only the OpenAI listing), and it can never be
    // TEXT-GENERATION drift.
    //
    // `-live` carries a second, independently observed capability fact. The Live
    // leg's discovery filters SOLELY on declared `bidiGenerateContent` (no name
    // heuristic — see ws-gemini-live.drift.ts), and it selected this id, so the
    // model does declare that method. Google then refused the session out of
    // band: `code=1007 reason="The requested combination of response modalities
    // (AUDIO) is not supported by the model. models/gemini-3.5-transcribe-live"`
    // (run 33296393200). So it is a bidi Live surface that emits TEXT and cannot
    // emit AUDIO — a streaming transcriber, not a native-audio model.
    //
    // NOTE membership here is a CLASSIFICATION for the `/models` listing check
    // in models.drift.ts and nothing more: it says the family is accounted for,
    // not which endpoints aimock implements for it. Mirrors the OpenAI
    // `gpt-transcribe` / `gpt-live-transcribe` pair above.
    //
    // Decision: EXCLUDE, recorded in
    // drift-proposals/gemini-gemini-3.5-transcribe-new-family.md and
    // drift-proposals/gemini-gemini-3.5-transcribe-live-new-family.md.
    "gemini-3.5-transcribe",
    "gemini-3.5-transcribe-live",
    // Gemini Transcribe 1, first listed by the daily /models canary in Drift
    // Tests run 48940034673 (2026-12-11, 10:09 PM PST) and routed to
    // needs-human PR #707. Google model card published 2026-12-10: the
    // successor to Gemini 3.5 Transcribe, input audio -> output text
    // (speech-to-text). It emits no chat completion of its own; the text it
    // returns is a transcript of the caller's audio.
    //
    // Classified on DECLARED CAPABILITY, not on the "transcribe" substring, and
    // excluded for the same reason as `gemini-3.5-transcribe` above: a
    // voice/audio surface, classified only here (the realtime canary reads
    // only the OpenAI listing), that can never be TEXT-GENERATION drift. Its
    // streaming sibling `gemini-transcribe-live-1` is a distinct family and is
    // not listed yet; classify it on its own flag.
    //
    // Decision: EXCLUDE, recorded in
    // drift-proposals/gemini-gemini-transcribe-1-new-family.md.
    "gemini-transcribe-1",
    // Gemini Omni Flash, GA 2026-08-27. Non-text generative media, in the same
    // category as the veo-* / lyria-* / imagen-* entries.
    //
    // Classified on DECLARED CAPABILITY, not on the "omni" substring — "omni"
    // names OpenAI's TEXT-capable omni line, so the substring would have argued
    // the opposite. Google's release note calls it "our fast, conversational
    // video generation and editing model", and its model-card signature is
    // input `Video with audio` -> output `Video with audio` (extension,
    // keyframe interpolation, 360p-4K). It produces no text turn, so it cannot
    // be text-generation drift. Its `-preview` sibling `gemini-omni-flash-preview`
    // is already auto-excluded by PREVIEW_FAMILY; this GA id carries no
    // `-preview` token, so that rule cannot reach it and it must be enumerated.
    //
    // Decision: EXCLUDE, recorded in
    // drift-proposals/gemini-gemini-omni-1.1-flash-new-family.md.
    "gemini-omni-1.1-flash",
    // Gemini Omni 1.2 Flash, first listed 2026-11-05 (Fix Drift run
    // 42174168128): the stable successor to `gemini-omni-1.1-flash` on the same
    // model card (`/docs/models/gemini-omni-flash`), which says 1.1 routes to
    // 1.2 on 2026-12-03. Same category: video generation and editing. Input
    // text/image/video, output video with native audio plus text. The text is
    // a by-product of a video turn, not a chat turn, so the family is excluded
    // like `gemini-nano-banana-2.1` (image AND text output) and not included.
    //
    // Decision: EXCLUDE, recorded in
    // drift-proposals/gemini-gemini-omni-1.2-flash-new-family.md.
    "gemini-omni-1.2-flash",
    // Restricted EARLY-ACCESS (EAP) surface, not a GA tier. Google's own live
    // /models entry declares `displayName` AND `description` as
    // "[Confidential] Gemini 3.7 Flash Video Understanding EAP" — the only one
    // of the 54 live entries carrying either marker. NOT excluded for being
    // "video" by name: it genuinely declares `generateContent` (same method set
    // as its GA sibling gemini-3.7-flash), so it IS text-capable. It is excluded
    // because it is a gated pre-GA surface, which is the same policy
    // PREVIEW_FAMILY applies to every `-preview` tier — aimock does not mock
    // pre-GA surfaces. It carries no trailing `-preview` token, so that rule
    // cannot reach it and it must be enumerated here (mirrors the
    // `-preview-tts` / `-preview-customtools` entries above).
    //
    // Decision: EXCLUDE, recorded in
    // drift-proposals/gemini-gemini-3.7-flash-video-understanding-eap-new-family.md.
    "gemini-3.7-flash-video-understanding-eap",
    // Access-restricted (Fairwind cyber-defender program only), no GA yet; flip to include at GA like gemini-4-argon.
    // Decision: EXCLUDE, recorded in drift-proposals/gemini-gemini-4-carbon-new-family.md.
    "gemini-4-carbon",
    // Lyria 3.5, the GA tier of Google's music-generation line. Non-text
    // generative media, same category as the imagen-* / veo-* /
    // gemini-omni-1.1-flash entries.
    //
    // This one is the sharpest case yet for classifying on the model card rather
    // than on `supportedGenerationMethods` ALONE: it declares
    // `[generateContent, countTokens]`, so a methods-only rule would have called
    // it text-capable and argued INCLUDE. Its own live entry settles it —
    // `displayName: "Lyria 3.5"`, `description: "Music Generation model"`. It
    // emits audio, not a text turn, so it can never be text-generation drift.
    // (Mirrors `gemini-omni-1.1-flash` above, where the name argued the wrong way
    // and the card decided.)
    //
    // Its `-preview` siblings `lyria-3-clip-preview` and `lyria-3-pro-preview`
    // are already auto-excluded by PREVIEW_FAMILY; this GA id carries no
    // `-preview` token, so that rule cannot reach it and it must be enumerated.
    //
    // Decision: EXCLUDE, recorded in
    // drift-proposals/gemini-lyria-3.5-new-family.md.
    "lyria-3.5",
    // Lyria 4, first listed 2026-12-16 (drift run 49732056848): the next GA
    // tier of the same music-generation line as `lyria-3.5` above. Non-text
    // generative media (audio out, no text turn), so never text-generation
    // drift. No `-preview` token, so PREVIEW_FAMILY cannot reach it.
    //
    // Decision: EXCLUDE (needs-human note: drift-proposals/gemini-lyria-4-new-family.md).
    "lyria-4",
    // Pre-GA moving alias, first listed 2026-09-22 (drift runs 35695604021 and
    // 35827604040). The id says both things itself: `-preview` (aimock does not
    // mock preview surfaces — the PREVIEW_FAMILY policy) and `-latest` (a
    // moving alias, not a stable family — the same policy as
    // `gemini-flash-latest` / `gemini-flash-lite-latest` / `gemini-pro-latest`
    // above). Its pinned sibling `antigravity-preview-05` is already
    // auto-excluded by PREVIEW_FAMILY; this id ends in `-latest`, not `-preview`
    // or `-preview-<digits>`, so that rule cannot reach it and it must be
    // enumerated. Not a voice family, so no knownVoiceModelFamilies pairing.
    //
    // Decision: EXCLUDE, recorded in
    // drift-proposals/gemini-antigravity-preview-latest-new-family.md.
    "antigravity-preview-latest",
    // Gemini 3.8 Flash TTS and Flash Lite TTS, first listed 2026-09-24 (drift
    // run 35963561763). Text-to-speech, the same category as the enumerated
    // `gemini-2.5-*-preview-tts` entries above and the pattern-excluded
    // `gemini-3.1-flash-tts-preview`. These ids end in `-tts`, not `-preview`,
    // so no rule reaches them and they must be enumerated.
    //
    // Classified on the live model, not on the "tts" substring alone, and NOT
    // on `supportedGenerationMethods` alone. Both ids declare `generateContent`
    // (their list, `[generateContent, countTokens, batchGenerateContent]`, is
    // the text tier `gemini-3.8-flash`'s list minus `createCachedContent`), so a
    // methods-only rule would have argued INCLUDE (the `lyria-3.5` trap above).
    //
    // The deciding fact is the probe: a plain text generateContent call to each
    // id returned 200 with a single `inlineData` part, `mimeType: "audio/wav"`,
    // no text part, and `candidatesTokensDetails` `modality: "AUDIO"`
    // (`gemini-3.8-flash-lite-tts` probed live 2026-10-02;
    // `gemini-3.8-flash-tts` probed live 2026-10-02 and re-probed 2026-10-05,
    // the re-probe recording the `modality: "AUDIO"` field). They emit audio,
    // not a text turn, so they can never be text-generation drift. The listing
    // entries corroborate it: `displayName: "Gemini 3.8 Flash TTS"` /
    // `"Gemini 3.8 Flash Lite TTS"`, and `inputTokenLimit: 8192` (vs 1048576 for the text
    // tier `gemini-3.8-flash`) — identical to `gemini-2.5-flash-preview-tts`.
    //
    // No knownVoiceModelFamilies pairing: that seed set is watched only by the
    // OpenAI realtime canary (ws-realtime.drift.ts reads listOpenAIModels), and
    // neither id declares `bidiGenerateContent`, so the Gemini Live leg does
    // not select them.
    //
    // Decision: EXCLUDE, recorded in
    // drift-proposals/gemini-gemini-3.8-flash-tts-new-family.md and
    // drift-proposals/gemini-gemini-3.8-flash-lite-tts-new-family.md.
    "gemini-3.8-flash-tts",
    "gemini-3.8-flash-lite-tts",
    // NOTE: every `-preview` family (gemini-3.x preview tiers, deep-research
    // previews, antigravity-preview-05, computer-use-preview-10, image/tts/robotics
    // previews, lyria/veo/nano-banana previews, gemini-embedding-2-preview, …) is
    // auto-excluded by the PREVIEW_FAMILY rule (see isClassifiedFamily below).
  ]),
};

/**
 * Families a healthy live `/models` listing NO LONGER CONTAINS — the provider
 * retired them. Appended MECHANICALLY by `scripts/drift-sync.ts` on the morning
 * it first observes the absence, one entry per family, comment-marked with the
 * date and whether aimock's own source still references it.
 *
 * WHY THIS EXISTS. A provider-confirmed deprecation is a FACT, not a decision:
 * the provider's own listing already says the family is gone, so there is
 * nothing for a human to decide and no reason to page one. But the detector is
 * a pure `includeFamilies − live` diff, so without somewhere to WRITE the fact
 * down it re-derives the same ten deprecations every single morning, forever.
 * This set is that ledger, and `isRecordedDeprecation` is what takes a recorded
 * family out of the candidate set (see `detectDeprecatedFamiliesForSync` in
 * `scripts/drift-sync.ts` — the same shape as the `isForwardLookingFamily`
 * filter beside it).
 *
 * RECORDING IS NOT REMOVING, DELIBERATELY. A family recorded here STAYS in
 * `includeFamilies` and aimock KEEPS MOCKING IT. Users' tests pin retired model
 * ids for years, and dropping a mocked family would break them; the upstream
 * catalog shrinking is not a reason for aimock's to. So this set records what
 * the PROVIDER did, never what aimock serves — nothing on the serving path may
 * read it (asserted in `model-registry.test.ts`).
 *
 * IT IS NOT A CLASSIFICATION SET. `isClassifiedFamily` does not consult it, so
 * an entry here can neither classify a family nor silence a new-family alert.
 * Its only effect is to stop re-recording a deprecation already recorded.
 *
 * DELIBERATELY NOT MEMBERSHIP-PINNED in `logic-pin.test.ts`, unlike
 * `includeFamilies`/`excludeFamilies`/`FORWARD_LOOKING_FAMILIES`. Pinning it
 * would make every mechanical append fail drift-sync's own gate-2 (the pin
 * re-assert) and revert itself — the pin and the ledger are mutually exclusive
 * by construction. That costs nothing, because the one-line silencing edit a
 * pin defends against has no target here: this set gates no alert a human ever
 * sees. The invariant that DOES matter is enforced as a test instead —
 * `deprecatedFamilies[p] ⊆ includeFamilies[p]`, i.e. only a family aimock
 * actually mocks can be recorded as retired.
 *
 * CLEANING UP (optional, human, never automatic). Once nothing references a
 * recorded family, it may be dropped from aimock entirely: delete it from BOTH
 * `includeFamilies[provider]` and this set, then re-pin
 * `DATA_FROZEN["includeFamilies.<provider>"]` in `logic-pin.test.ts`. All three
 * edits belong in ONE reviewed commit — the re-pin is exactly the deliberate
 * human decision the pin exists to force, which is why drift-sync never makes
 * it. Nothing breaks if it is never done; the family just keeps being mocked.
 */
export const deprecatedFamilies: Record<Provider, Set<string>> = {
  openai: familySet("openai", [
    // drift-sync appends recorded deprecations here.
    "gpt-3.5-turbo", // DEPRECATED 2026-11-07 (drift-sync): absent from live /models; still referenced in aimock source — mock retained
    "gpt-4", // DEPRECATED 2026-11-07 (drift-sync): absent from live /models; still referenced in aimock source — mock retained
    "gpt-4-turbo", // DEPRECATED 2026-11-07 (drift-sync): absent from live /models; still referenced in aimock source — mock retained
    "gpt-4.1-nano", // DEPRECATED 2026-11-07 (drift-sync): absent from live /models; still referenced in aimock source — mock retained
    "gpt-5-chat-latest", // DEPRECATED 2026-11-07 (drift-sync): absent from live /models; no remaining aimock reference — droppable from includeFamilies in a reviewed re-pin
    "gpt-5-codex", // DEPRECATED 2026-11-07 (drift-sync): absent from live /models; no remaining aimock reference — droppable from includeFamilies in a reviewed re-pin
    "gpt-5.1-chat-latest", // DEPRECATED 2026-11-07 (drift-sync): absent from live /models; no remaining aimock reference — droppable from includeFamilies in a reviewed re-pin
    "gpt-5.1-codex", // DEPRECATED 2026-11-07 (drift-sync): absent from live /models; no remaining aimock reference — droppable from includeFamilies in a reviewed re-pin
    "gpt-5.1-codex-max", // DEPRECATED 2026-11-07 (drift-sync): absent from live /models; no remaining aimock reference — droppable from includeFamilies in a reviewed re-pin
    "gpt-5.1-codex-mini", // DEPRECATED 2026-11-07 (drift-sync): absent from live /models; no remaining aimock reference — droppable from includeFamilies in a reviewed re-pin
    "gpt-5.2-chat-latest", // DEPRECATED 2026-11-07 (drift-sync): absent from live /models; no remaining aimock reference — droppable from includeFamilies in a reviewed re-pin
    "gpt-5.2-codex", // DEPRECATED 2026-11-07 (drift-sync): absent from live /models; no remaining aimock reference — droppable from includeFamilies in a reviewed re-pin
    "gpt-5.3-chat-latest", // DEPRECATED 2026-11-07 (drift-sync): absent from live /models; no remaining aimock reference — droppable from includeFamilies in a reviewed re-pin
    "o1", // DEPRECATED 2026-11-07 (drift-sync): absent from live /models; still referenced in aimock source — mock retained
    "o1-pro", // DEPRECATED 2026-11-07 (drift-sync): absent from live /models; no remaining aimock reference — droppable from includeFamilies in a reviewed re-pin
    "o3-mini", // DEPRECATED 2026-11-07 (drift-sync): absent from live /models; still referenced in aimock source — mock retained
    "o4-mini", // DEPRECATED 2026-11-07 (drift-sync): absent from live /models; still referenced in aimock source — mock retained
    "gpt-5", // DEPRECATED 2026-12-12 (drift-sync): absent from live /models; still referenced in aimock source — mock retained
    "gpt-5-mini", // DEPRECATED 2026-12-12 (drift-sync): absent from live /models; still referenced in aimock source — mock retained
    "gpt-5-nano", // DEPRECATED 2026-12-12 (drift-sync): absent from live /models; no remaining aimock reference — droppable from includeFamilies in a reviewed re-pin
    "gpt-5-pro", // DEPRECATED 2026-12-12 (drift-sync): absent from live /models; no remaining aimock reference — droppable from includeFamilies in a reviewed re-pin
    "o3", // DEPRECATED 2026-12-12 (drift-sync): absent from live /models; still referenced in aimock source — mock retained
    "o3-pro", // DEPRECATED 2026-12-12 (drift-sync): absent from live /models; no remaining aimock reference — droppable from includeFamilies in a reviewed re-pin
  ]),
  anthropic: familySet("anthropic", [
    // drift-sync appends recorded deprecations here.
    "claude-3-5-haiku", // DEPRECATED 2026-08-07 (drift-sync): absent from live /models; still referenced in aimock source — mock retained
    "claude-3-5-sonnet", // DEPRECATED 2026-08-07 (drift-sync): absent from live /models; still referenced in aimock source — mock retained
    "claude-3-7-sonnet", // DEPRECATED 2026-08-07 (drift-sync): absent from live /models; still referenced in aimock source — mock retained
    "claude-3-haiku", // DEPRECATED 2026-08-07 (drift-sync): absent from live /models; still referenced in aimock source — mock retained
    "claude-3-opus", // DEPRECATED 2026-08-07 (drift-sync): absent from live /models; still referenced in aimock source — mock retained
    "claude-3-sonnet", // DEPRECATED 2026-08-07 (drift-sync): absent from live /models; still referenced in aimock source — mock retained
    "claude-haiku-4", // DEPRECATED 2026-08-07 (drift-sync): absent from live /models; still referenced in aimock source — mock retained
    "claude-opus-4", // DEPRECATED 2026-08-07 (drift-sync): absent from live /models; still referenced in aimock source — mock retained
    "claude-opus-4-1", // DEPRECATED 2026-08-07 (drift-sync): absent from live /models; no remaining aimock reference — droppable from includeFamilies in a reviewed re-pin
    "claude-sonnet-4", // DEPRECATED 2026-08-07 (drift-sync): absent from live /models; still referenced in aimock source — mock retained
    "claude-sonnet-4-5", // DEPRECATED 2026-12-01 (drift-sync): absent from live /models; still referenced in aimock source — mock retained
  ]),
  gemini: familySet("gemini", [
    // drift-sync appends recorded deprecations here.
    "gemini-2.0-flash", // DEPRECATED 2026-08-12 (drift-sync): absent from live /models; still referenced in aimock source — mock retained
    "gemini-2.0-flash-lite", // DEPRECATED 2026-08-12 (drift-sync): absent from live /models; no remaining aimock reference — droppable from includeFamilies in a reviewed re-pin
  ]),
};

/**
 * True when `family`'s retirement has already been recorded in
 * {@link deprecatedFamilies} — i.e. the provider's listing dropped it, the fact
 * is written down, and re-detecting it is noise rather than news.
 *
 * Deliberately separate from {@link isClassifiedFamily}: classification decides
 * whether a LIVE family is drift, this decides whether a MISSING family is news.
 */
export function isRecordedDeprecation(family: string, provider: Provider): boolean {
  return deprecatedFamilies[provider].has(family);
}

/**
 * aimock "provider mode" names: internal routing names that reuse a real
 * upstream provider key but are NOT model ids any provider's `/models` endpoint
 * exposes. Provider-agnostic allowlist so both the drift check and the builder
 * cross-check exclude the exact same tokens (never false-positive drift).
 */
export const NON_MODEL_TOKENS: Set<string> = new Set(["gemini-interactions"]);

/**
 * Durable EXCLUDE-BY-RULE predicate for preview/experimental families.
 *
 * Preview tiers (`gemini-3-pro-preview`, `gpt-4o-search-preview`,
 * `antigravity-preview-05`, …) are unstable and short-lived: providers ship a
 * new one on nearly every release wave, and each one that lands would otherwise
 * re-fire the daily drift canary as a brand-new UNCLASSIFIED family, forcing a
 * registry edit per preview forever (that is exactly how the Gemini-3.x wave
 * surfaced — the exclude set was a hand-maintained list with no preview rule).
 * A pattern rule auto-excludes every current AND future `-preview` family with
 * zero registry churn, and re-alerting on each new preview tier is precisely the
 * whack-a-mole this hardening removes.
 *
 * The pattern intentionally matches ONLY a trailing `-preview` token, optionally
 * followed by a short numeric build tag the normalizer does not strip
 * (`-preview-04`, `-preview-05`, `-preview-10`, `-preview-12`). The `-\d+` tail
 * is unbounded on purpose — a 1-2 digit build tag survives the normalizer
 * (`BUILD_TAG_SUFFIX` only strips 3-4 digit tails), and a longer numeric tail on
 * a `-preview` token is still unambiguously a preview surface, so there is no
 * upper bound to enforce. It deliberately does NOT match interior
 * `-preview-<word>` suffixes like `-preview-tts` / `-preview-customtools`; those
 * are non-text specialty surfaces enumerated explicitly in `excludeFamilies` so
 * their category (tts / custom-tools) stays documented rather than swept under a
 * blanket rule.
 *
 * TRADEOFF — previews are BLANKET-excluded until GA, per policy. This
 * intentionally SILENCES the canary on new text previews (e.g. `o1-preview`,
 * `gpt-4.5-preview`, a `gemini-3` chat preview) until they drop the `-preview`
 * suffix and go GA. There is no include-side escape hatch: aimock does not mock
 * preview surfaces, so re-alerting on each new preview tier is precisely the
 * whack-a-mole this rule removes. If aimock ever needs to mock a specific
 * preview surface, add explicit handling then.
 *
 * IMPORTANT — this lives at the CLASSIFICATION layer, NOT the normalizer. The
 * normalizer is left untouched so preview family keys stay DISTINCT: a genuinely
 * new preview family is still visible as its own key (never collapsed onto its GA
 * sibling), which preserves the canary's ability to surface new families while
 * making previews self-excluding.
 */
export const PREVIEW_FAMILY = /-preview(-\d+)?$/;

/**
 * Durable EXCLUDE-BY-RULE predicate for the open-weight Gemma line.
 *
 * Gemma is open-weight and NOT mocked on aimock's Gemini surface (no code /
 * fixtures); it only rides the shared Gemini `/models` listing. Every current
 * AND future Gemma variant (`gemma-4-26b-a4b-it`, `gemma-4-31b-it`, …) is
 * out of scope, so a pattern rule auto-excludes them with zero registry churn —
 * mirroring the PREVIEW_FAMILY rationale. Reversible by future explicit handling
 * if a Gemma fixture is ever added.
 */
export const GEMMA_FAMILY = /^gemma(-|$)/;

/**
 * A NORMALIZED family key is already classified if it is in `include ∪ exclude`,
 * OR it matches an exclude-by-rule pattern (preview, gemma). Both the live drift
 * check (`unclassifiedFamilies`) and the builder/fixture cross-check use this
 * single predicate so their classification surfaces cannot drift apart.
 *
 * There is deliberately NO include-side escape hatch: previews and Gemma are
 * blanket-excluded (aimock does not mock either surface), so an include entry
 * could never legitimately collide with an exclude rule. The intersection
 * `include ∩ (preview ∪ gemma)` is empty by construction.
 */
export function isClassifiedFamily(family: string, provider: Provider): boolean {
  if (includeFamilies[provider].has(family)) return true;
  if (excludeFamilies[provider].has(family)) return true;
  if (PREVIEW_FAMILY.test(family)) return true; // exclude-by-rule
  if (GEMMA_FAMILY.test(family)) return true; // exclude-by-rule
  return false;
}
