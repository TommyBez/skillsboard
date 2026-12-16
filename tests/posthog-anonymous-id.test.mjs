import assert from "node:assert/strict"
import test from "node:test"
import { readPostHogAnonymousId } from "../lib/posthog-anonymous-id.ts"

test("Claude failure analytics reuse only a valid anonymous PostHog cookie ID", () => {
  const distinct_id = "019e4bd4-28bf-76e4-abba-384859ada944"
  assert.equal(readPostHogAnonymousId(JSON.stringify({ $user_state: "anonymous", distinct_id })), distinct_id)
  assert.equal(readPostHogAnonymousId(JSON.stringify({ $user_state: "identified", distinct_id })), undefined)
  assert.equal(readPostHogAnonymousId(JSON.stringify({ $user_state: "anonymous", distinct_id: "x@invalid.test" })), undefined)
  assert.equal(readPostHogAnonymousId("not-json"), undefined)
  assert.equal(readPostHogAnonymousId(null), undefined)
})
