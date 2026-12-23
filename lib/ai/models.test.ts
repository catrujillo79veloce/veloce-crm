// Tests for the per-model request settings.   npm test

import { test } from "node:test"
import assert from "node:assert/strict"

import { CHAT_FALLBACK_MODEL, chatRequestOptions, isLegacyChatModel } from "@/lib/ai/models"

test("Sonnet 5.x never gets thinking 'disabled' (it is a 400 there)", () => {
  assert.deepEqual(chatRequestOptions("claude-sonnet-5-5").thinking, { type: "between_tools" })
  assert.equal(chatRequestOptions("claude-sonnet-5-5").output_config.effort, "low")
})

test("the 4.x fallback keeps the settings it always had", () => {
  assert.equal(isLegacyChatModel(CHAT_FALLBACK_MODEL), true)
  assert.deepEqual(chatRequestOptions("claude-sonnet-4-6").thinking, { type: "disabled" })
  assert.equal(isLegacyChatModel("claude-haiku-4-5"), true)
  assert.equal(isLegacyChatModel("claude-sonnet-5-6"), false)
})
