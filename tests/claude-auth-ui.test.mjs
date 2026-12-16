import assert from "node:assert/strict"
import { test } from "node:test"

import "./helpers/register-app-aliases.mjs"

const { CLAUDE_AUTH_ERRORS } = await import("../lib/claude-auth/contract.ts")
const { claudeAuthErrorMessages, claudeOtpLinkErrorMessage } = await import("../lib/claude-auth/messages.ts")
const { getOAuthAuthorizeContinuePath, getOAuthQueryString } = await import("../lib/oauth-continue.ts")

test("every Claude error has its message, and none blames the person", () => {
  assert.deepEqual(Object.keys(claudeAuthErrorMessages).sort(), [...CLAUDE_AUTH_ERRORS].sort())
  assert.equal(
    claudeAuthErrorMessages.access_denied,
    "Claude sign-in didn’t complete. Try again, or use your email instead.",
  )
  assert.equal(
    claudeAuthErrorMessages.provider_error,
    "We couldn’t sign you in with Claude. Try again, or use your email instead.",
  )
  assert.equal(claudeAuthErrorMessages.invalid_callback, claudeAuthErrorMessages.provider_error)
  assert.equal(
    claudeAuthErrorMessages.account_not_linked,
    "To connect Claude to your existing account, sign in once with the code we email you.",
  )
  assert.equal(
    claudeAuthErrorMessages.already_linked_other_user,
    "This Claude account is already connected to another Skills Board account.",
  )
  for (const message of Object.values(claudeAuthErrorMessages)) {
    assert.doesNotMatch(message, /declin|refus|denied|cancel/i)
  }
})

test("a failed link after the code never says the sign-in failed", () => {
  assert.equal(
    claudeOtpLinkErrorMessage("provider_error"),
    "We couldn’t connect your Claude account. You can try again the next time you sign in.",
  )
  assert.equal(claudeOtpLinkErrorMessage("already_linked_other_user"), claudeAuthErrorMessages.already_linked_other_user)
  assert.equal(claudeOtpLinkErrorMessage("toString"), null)
  assert.equal(claudeOtpLinkErrorMessage(null), null)
})

test("a Claude error never joins the MCP request it returned to", () => {
  const request = { client_id: "client", response_type: "code", state: "s", sig: "a+b/c=", ba_param: ["client_id", "state"] }
  const failed = { ...request, error: "access_denied" }
  assert.equal(getOAuthQueryString(failed), getOAuthQueryString(request))
  assert.equal(getOAuthAuthorizeContinuePath(failed), getOAuthAuthorizeContinuePath(request))
})
