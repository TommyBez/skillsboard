import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { test } from "node:test"

import "./helpers/register-app-aliases.mjs"

const { CLAUDE_AUTH_ERRORS } = await import("../lib/claude-auth/contract.ts")
const { claudeAuthErrorMessages, claudeOtpLinkErrorMessage } = await import("../lib/claude-auth/messages.ts")
const { getClaudeErrorParam, getOAuthAuthorizeContinuePath, getOAuthQueryString } = await import("../lib/oauth-continue.ts")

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
  assert.equal(
    claudeOtpLinkErrorMessage("intent_unavailable"),
    "Your Claude link expired. Sign in with Claude again to connect it.",
  )
  assert.equal(claudeOtpLinkErrorMessage("toString"), null)
  assert.equal(claudeOtpLinkErrorMessage(null), null)
})

test("the MCP request keeps every parameter it signed, and Claude's code never joins it", () => {
  const entries = (params) => Object.entries(params).flatMap(([key, value]) => [value].flat().map((item) => [key, item]))
  const request = { client_id: "client", response_type: "code", state: "s", sig: "a+b/c=" }
  for (const [signed, claudeParam] of [
    [{}, "claude_error"],
    [{ error: "access_denied" }, "claude_error"],
    [{ claude_error: ["access_denied", "x"], returnTo: "/terms" }, "claude_error_"],
    [{ claude_error: "access_denied", claude_error_: "access_denied" }, "claude_error__"],
  ]) {
    const all = { ...request, ...signed }
    const params = { ...all, ba_param: ["ba_param", ...Object.keys(all).filter((name) => name !== "sig")] }
    assert.equal(getClaudeErrorParam(params), undefined)

    const failed = { ...params, [claudeParam]: "provider_error" }
    assert.equal(getClaudeErrorParam(failed), "provider_error")
    assert.deepEqual([...new URLSearchParams(getOAuthQueryString(failed))], entries(params))
    assert.equal(getOAuthAuthorizeContinuePath(failed), `/api/auth/oauth2/authorize?${getOAuthQueryString(params)}`)
  }
  assert.equal(
    getOAuthQueryString({ ...request, returnTo: "/terms", claude_error: "provider_error" }),
    getOAuthQueryString(request),
  )
})

test("the click is reported from both pages, and the outcome only by the server", async () => {
  const authForm = await readFile(new URL("../components/auth-form.tsx", import.meta.url), "utf8")
  const start = authForm.indexOf("async function handleClaudeSignIn")
  const beforeRequest = authForm.slice(start, authForm.indexOf("authClient.signIn", start))
  assert.match(
    beforeRequest,
    /CLAUDE_CLIENT_ANALYTICS_EVENT,\s*\{ method: "claude", signup_context: signupContext, page: mode \}/,
  )
  assert.doesNotMatch(beforeRequest, /isSignUp/)
  assert.doesNotMatch(authForm, /"user_signed_(?:in|up)",\s*\{ method: "claude"/)
})
