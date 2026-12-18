import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { test } from "node:test"
import { makeSignature } from "better-auth/crypto"

import "./helpers/register-app-aliases.mjs"

const { CLAUDE_AUTH_ERRORS } = await import("../lib/claude-auth/contract.ts")
const { claudeAuthErrorMessages, claudeOtpLinkErrorMessage } = await import("../lib/claude-auth/messages.ts")
const { readSignedOAuthQuery } = await import("../lib/oauth-continue.ts")

const { claudeErrorDestination, readClaudeEntryResult } = await import("../lib/claude-auth/entry-result.ts")
const secret = "unit-fixture-only"
const baseURL = "https://skillsboard.example"
const failure = { error: "access_denied" }

async function signedRequest(extra) {
  const query = new URLSearchParams({ client_id: "client", response_type: "code", exp: String(2 ** 32), ...extra })
  for (const name of [...query.keys(), "ba_param"].sort()) query.append("ba_param", name)
  query.sort()
  query.set("sig", await makeSignature(query.toString(), secret))
  return query
}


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
    "Confirm your email with the one-time code we send you to finish with Claude.",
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

test("only a verified OAuth query can reserve names, and only a signed Claude result is displayed", async () => {
  const original = await signedRequest({ claude_error: "provider_error", returnTo: "/terms" })
  const destination = new URL(await claudeErrorDestination(`/sign-in?${original}`, baseURL, failure, secret))
  const query = destination.searchParams
  const verified = await readSignedOAuthQuery(query, secret)
  assert.equal(verified?.toString(), original.toString())
  assert.deepEqual(await readClaudeEntryResult(query, verified, secret), {
    result: failure,
    parameter: ["claude_error_", query.get("claude_error_")],
  })

  const altered = new URLSearchParams(query)
  altered.append("ba_param", "claude_error_")
  assert.equal(await readSignedOAuthQuery(altered, secret), null)
  assert.equal(await readClaudeEntryResult(altered, null, secret), null)

  const ordinary = new URL(await claudeErrorDestination("/sign-up/?returnTo=%2Fterms", baseURL, failure, secret))
  ordinary.searchParams.append("ba_param", "claude_error")
  ordinary.searchParams.set("claude_error_", "provider_error")
  assert.equal(await readSignedOAuthQuery(ordinary.searchParams, secret), null)
  assert.deepEqual((await readClaudeEntryResult(ordinary.searchParams, null, secret))?.result, failure)
  ordinary.searchParams.set("claude_error", "provider_error")
  assert.equal(await readClaudeEntryResult(ordinary.searchParams, null, secret), null)
})

test("Better Auth's error page keeps its signed error", async () => {
  const original = await signedRequest({ error: "extension-value" })
  const destination = await claudeErrorDestination(`/api/auth/error?${original}`, baseURL, failure, secret)
  assert.equal(destination, `${baseURL}/api/auth/error?${original}`)
  assert.equal(
    await claudeErrorDestination("/api/auth/error", baseURL, failure, secret),
    `${baseURL}/api/auth/error?error=access_denied`,
  )
})

for (const state of ["missing", "altered", "expired"]) {
  test(`an OAuth query with signature state "${state}" does not suppress a valid Claude result`, async () => {
    const oauth = await signedRequest({ exp: state === "expired" ? "1" : String(2 ** 32) })
    if (state === "missing") oauth.delete("sig")
    if (state === "altered") oauth.append("ba_param", "claude_error")

    const destination = new URL(await claudeErrorDestination("/sign-in", baseURL, failure, secret))
    for (const [name, value] of oauth) destination.searchParams.append(name, value)
    const verified = await readSignedOAuthQuery(destination.searchParams, secret)
    assert.equal(verified, null)
    assert.deepEqual((await readClaudeEntryResult(destination.searchParams, verified, secret))?.result, failure)

    const callback = new URL(await claudeErrorDestination(`/sign-in?${oauth}`, baseURL, failure, secret))
    assert.deepEqual((await readClaudeEntryResult(callback.searchParams, null, secret))?.result, failure)
  })
}

test("the click is reported from both pages, and the outcome only by the server", async () => {
  const authForm = await readFile(new URL("../components/auth-form.tsx", import.meta.url), "utf8")
  const start = authForm.indexOf("async function handleClaudeSignIn")
  const beforeRequest = authForm.slice(start, authForm.indexOf("authEntryClient.signIn", start))
  assert.match(
    beforeRequest,
    /CLAUDE_CLIENT_ANALYTICS_EVENT,\s*\{ method: "claude", signup_context: signupContext, page: mode \}/,
  )
  assert.doesNotMatch(beforeRequest, /isSignUp/)
  assert.doesNotMatch(authForm, /"user_signed_(?:in|up)",\s*\{ method: "claude"/)
})
