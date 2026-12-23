// ---------------------------------------------------------------------------
// Single source of truth for Anthropic model IDs.
//
// Anthropic retires dated model SNAPSHOTS on a schedule. On 2026-06-15 the
// pinned "claude-sonnet-4-20250514" was retired and the whole bot went down
// for ~2 days. To make the next swap a one-line / one-env change instead of a
// multi-file hunt:
//   - use ALIASES here (no date suffix) so they track the latest minor, and
//   - allow a per-env override so the model can be rolled without a deploy.
//
// When changing models, see the Anthropic models reference for the current
// alias (e.g. claude-sonnet-4-6, claude-haiku-4-5, claude-opus-4-8).
// ---------------------------------------------------------------------------

/**
 * Conversational sales bot (WhatsApp / IG / FB replies).
 * Sonnet 5.5 since 23-dic-2026: $2/$10 per MTok vs $3/$15 for Sonnet 4.6, and
 * cache reads at $0.10. It rejects `thinking: {type: "disabled"}` and any
 * temperature/top_p/top_k (400), so its request is built differently — see
 * chatRequestOptions below.
 */
export const CHAT_MODEL = process.env.ANTHROPIC_CHAT_MODEL ?? "claude-sonnet-5-5"

/**
 * Used once if CHAT_MODEL answers 400 (a parameter the new model rejects), so a
 * bad model swap degrades to the old model instead of silencing the bot.
 */
export const CHAT_FALLBACK_MODEL = "claude-sonnet-4-6"

/** Models from the 4.x line accept thinking "disabled"; newer ones do not. */
export function isLegacyChatModel(model: string): boolean {
  return /^claude-(sonnet|haiku|opus)-4/.test(model)
}

/**
 * Fast-chat settings for short WhatsApp/IG sales replies: no up-front
 * thinking and low effort (snappy and cheap).
 *   - 4.x: thinking "disabled".
 *   - 5.x: "disabled" is a 400; the lowest setting is "between_tools", which
 *     turns off thinking before the answer. Not in the typings of SDK 0.88,
 *     hence the cast in the caller.
 */
export function chatRequestOptions(model: string): {
  thinking: { type: string }
  output_config: { effort: "low" }
} {
  return {
    thinking: { type: isLegacyChatModel(model) ? "disabled" : "between_tools" },
    output_config: { effort: "low" },
  }
}

/** Image captioning (vision). */
export const VISION_MODEL = process.env.ANTHROPIC_VISION_MODEL ?? "claude-sonnet-4-6"

/** Cheap, fast intent classification. */
export const INTENT_MODEL = process.env.ANTHROPIC_INTENT_MODEL ?? "claude-haiku-4-5"
