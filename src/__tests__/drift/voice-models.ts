/**
 * Known voice/audio model FAMILIES + drift detection for the OpenAI realtime
 * canary. Detection compares each candidate's NORMALIZED family (trailing dated
 * snapshot / build-tag suffixes stripped) against a known-family set, so dated
 * snapshots of a known family don't churn as false-positive drift.
 *
 * Extracted into its own side-effect-free module (no `describe`/`beforeAll`) so
 * both the live canary in ws-realtime.drift.ts AND its unit test can import the
 * SAME detection code path without the unit test transitively registering the
 * drift suite (which would spin up the drift server).
 */

import { normalizeModelFamily } from "./model-family.js";
import { listOpenAIModels } from "./providers.js";

/**
 * The GA realtime model FAMILIES. At least one voice/audio model whose
 * normalized family (see `normalizeVoiceModelFamily`) is one of these MUST
 * appear in the account's model list, otherwise the family was renamed/removed
 * (NO_GA drift). Entries are already normalized family keys — dated snapshots
 * such as `gpt-realtime-2025-08-28` collapse onto `gpt-realtime` and so match
 * here without being listed separately.
 */
export const gaRealtimeModels: readonly string[] = Object.freeze([
  "gpt-realtime",
  "gpt-realtime-2",
  "gpt-realtime-2.1",
  "gpt-realtime-2.1-mini",
  "gpt-realtime-1.5",
  "gpt-realtime-mini",
]);

/**
 * Normalize a voice/audio model id to its FAMILY KEY by stripping trailing
 * version/snapshot suffixes that OpenAI appends to already-known families. New
 * dated snapshots of an existing family land constantly (`tts-1-1106`,
 * `gpt-audio-2025-08-28`, `gpt-4o-mini-tts-2025-12-15`, …); appending every one
 * to a known-ID set never converges and turns the daily drift job permanently
 * red on false positives. Comparing the NORMALIZED family instead means only a
 * genuinely new family (e.g. `gpt-live-1-mini`) is ever flagged.
 *
 * This is a thin OpenAI-provider wrapper over the shared `normalizeModelFamily`
 * primitive (see `model-family.ts`), which owns the dated-snapshot/build-tag
 * strip loop. Behavior is byte-identical to the historical inline implementation
 * — a short numeric suffix like `gpt-live-1`'s trailing `-1` is a SINGLE digit
 * and is deliberately NOT stripped, so `gpt-live-1-mini` normalizes to
 * `gpt-live-1-mini` — an unknown family — and stays flagged, rather than being
 * over-stripped onto the now-known `gpt-live-1` (the whole point of the canary).
 */
function normalizeVoiceModelFamily(id: string): string {
  return normalizeModelFamily(id, "openai");
}

/**
 * The set of voice/audio model FAMILIES we already know about, keyed by the
 * normalized family (see `normalizeVoiceModelFamily`). A voice/audio model whose
 * NORMALIZED family is not in this set is surfaced as new/unknown drift, so a
 * newly-shipped family (e.g. `gpt-live`) is flagged the first time it appears —
 * while dated snapshots of a known family (e.g. `gpt-audio-2025-08-28`) collapse
 * onto their family and stay green.
 *
 * The listed ids are the family keys; the seed values are already normalized
 * (they carry no dated/build suffix), so building the set through
 * `normalizeVoiceModelFamily` is idempotent and keeps the two in lockstep.
 *
 * Module-private on purpose, and so is the detector that reads it: code outside
 * this file can neither add to the set nor run the detection on a listing it
 * chose. Readers get {@link isKnownVoiceModelFamily} (membership) and
 * {@link listKnownVoiceModelFamilies} (a sorted copy, for the membership pin).
 */
const knownVoiceModelFamilies = new Set(
  [
    // GA realtime family (dated/versioned variants normalize onto these).
    "gpt-realtime",
    "gpt-realtime-2",
    "gpt-realtime-2.1",
    "gpt-realtime-2.1-mini",
    "gpt-realtime-1.5",
    "gpt-realtime-mini",
    // Translate/whisper realtime variants
    "gpt-realtime-translate",
    "gpt-realtime-whisper",
    // Audio models also valid in realtime sessions
    "gpt-audio",
    "gpt-audio-1.5",
    "gpt-audio-mini",
    // Transcription/translation models
    "gpt-4o-transcribe",
    "gpt-4o-mini-transcribe",
    "gpt-4o-transcribe-diarize",
    "gpt-transcribe",
    "gpt-live-transcribe",
    // 2026-09-10 full-duplex voice line. `gpt-live-1` (GPT-Live-1, the
    // `/v1/live/sessions` endpoint) is ALSO in `excludeFamilies.openai`. The two
    // sets are deliberately DISJOINT surfaces — this one silences the realtime
    // canary in ws-realtime.drift.ts, that one silences the `/models`
    // classification check in models.drift.ts — so a voice family needs the
    // entry in BOTH or the half it is missing from stays red. Same treatment as
    // the gpt-transcribe / gpt-live-transcribe pair above (936b59c).
    // Decision: EXCLUDE, recorded in
    // drift-proposals/openai-gpt-live-1-new-family.md.
    // NOTE: `gpt-live-1-mini` is deliberately NOT here — it has not been
    // observed and is not classified, so it remains this canary's live
    // negative control.
    "gpt-live-1",
    // `gpt-live-1.1` (a point release of the same line; the `.1`
    // version token keeps it a separate family) is ALSO in
    // `excludeFamilies.openai`, for the same disjoint-surface reason.
    // Decision: EXCLUDE, recorded in
    // drift-proposals/openai-gpt-live-1.1-new-family.md.
    "gpt-live-1.1",
    // `gpt-live-1.2` (the next point release; full-duplex voice with live
    // video input, `v1/live/sessions` only) is ALSO in
    // `excludeFamilies.openai`, for the same disjoint-surface reason.
    // Decision: EXCLUDE, recorded in
    // drift-proposals/openai-gpt-live-1.2-new-family.md.
    "gpt-live-1.2",
    "whisper-1",
    // Legacy preview models (may still appear)
    "gpt-4o-realtime-preview",
    "gpt-4o-mini-realtime-preview",
    // TTS / speech-out models (voice family, no "realtime" substring)
    "gpt-4o-mini-tts",
    "tts-1",
    "tts-1-hd",
  ].map(normalizeVoiceModelFamily),
);

/**
 * Is `id`'s NORMALIZED family already in the voice seed set? Read-only: this is
 * the membership answer `needsVoiceSeedSetEdit` in scripts/drift-sync.ts needs,
 * without handing out the set itself.
 */
export function isKnownVoiceModelFamily(id: string): boolean {
  return knownVoiceModelFamilies.has(normalizeVoiceModelFamily(id));
}

/** A sorted COPY of the voice seed set, for logic-pin.test.ts's membership pin. */
export function listKnownVoiceModelFamilies(): string[] {
  return [...knownVoiceModelFamilies].sort();
}

/**
 * Match a model id that belongs to the voice/audio family the realtime canary
 * is responsible for. This is DELIBERATELY broader than the old
 * `id.includes("realtime")` filter: a new full-duplex voice family whose id
 * lacks the "realtime" substring (e.g. OpenAI's `gpt-live-1` line) would
 * previously never enter the unknown-model computation and so slip past
 * the canary silently. Matching on the broader voice/audio vocabulary closes
 * that blind spot generally — the point is "a new audio/voice model family the
 * account hasn't seen before gets flagged", not a one-off hardcode of gpt-live.
 *
 * Chat/text/image/embedding models (gpt-4o, gpt-5, dall-e, text-embedding-*,
 * etc.) do NOT match, so they never become false-positive "unknown voice" drift.
 */
export function isVoiceModelId(id: string): boolean {
  return /(?:realtime|audio|\blive\b|-live|transcribe|whisper|voice|\btts\b|-tts)/i.test(id);
}

/**
 * Result of running the known-voice-models drift detection over a model list.
 */
export interface VoiceModelDriftResult {
  /** Every model id that matched the voice/audio family matcher. */
  candidateModels: string[];
  /**
   * Voice/audio ids whose NORMALIZED family is not in knownVoiceModelFamilies —
   * new/unknown drift. Dated snapshots of a known family (e.g.
   * `gpt-audio-2025-08-28`) collapse onto their family and are NOT listed.
   */
  unknown: string[];
  /** Whether at least one GA realtime model (by family) is present. */
  hasGA: boolean;
}

/**
 * The detection itself. Given a raw `GET /v1/models` id list, compute the
 * voice/audio candidates, the unknown (new-family) subset, and GA presence.
 * Module-private: the only caller is {@link detectOpenAIVoiceModelDrift}, so the
 * detection only ever runs on the OpenAI listing. Unit tests reach it through
 * that entry with `fetch` stubbed to return a representative listing.
 */
function detectVoiceModelDrift(models: string[]): VoiceModelDriftResult {
  const candidateModels = models.filter(isVoiceModelId);
  const unknown = candidateModels.filter(
    (m) => !knownVoiceModelFamilies.has(normalizeVoiceModelFamily(m)),
  );
  const hasGA = candidateModels.some((m) =>
    gaRealtimeModels.includes(normalizeVoiceModelFamily(m)),
  );
  return { candidateModels, unknown, hasGA };
}

/**
 * The ONLY exported way to run voice-drift detection. It fetches the OpenAI
 * `/models` listing itself, so no caller can hand it any other provider's
 * listing: there is no listing parameter to pass one through.
 *
 * `needsVoiceSeedSetEdit` in scripts/drift-sync.ts routes decided voice families
 * to a human ONLY for `VOICE_SEED_SET_PROVIDER` ("openai"). That scope is correct
 * only while the detection runs on OpenAI's listing and nobody else's.
 * drift-sync-gate-determinism.test.ts pins this module's runtime exports and
 * that this entry fetches only from api.openai.com.
 */
export async function detectOpenAIVoiceModelDrift(apiKey: string): Promise<VoiceModelDriftResult> {
  return detectVoiceModelDrift(await listOpenAIModels(apiKey));
}
