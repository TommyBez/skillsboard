import assert from "node:assert/strict"
import test from "node:test"
import { claudeErrorDestination, isClaudeAuthError, takeFrameworkError } from "../lib/claude-auth/contract.ts"
import {
  asciiEmail,
  claudeLinkDecision,
  getClaudeOAuthConfig,
  mapClaudeCallbackError,
} from "../lib/claude-auth/policy.ts"

const localUser = { id: "local", emailVerified: true }
const claims = { email: "person@example.invalid", emailVerified: true }

for (const [label, input, result] of [
  ["sub owner wins", { ownerId: "owner", localUser }, "owned"],
  ["new subject and verified email", {}, "new_user"],
  ["new subject and unverified email", { emailVerified: false }, "otp_required"],
  ["both emails verified", { localUser }, "auto_link"],
  ["provider email unverified", { localUser, emailVerified: false }, "otp_required"],
  ["local email unverified", { localUser: { ...localUser, emailVerified: false } }, "otp_required"],
  ["new subject with Unicode email", { email: null }, "invalid_email"],
  ["existing subject with Unicode email", { email: null, ownerId: "owner" }, "owned"],
]) {
  test(label, () => assert.equal(claudeLinkDecision({ ...claims, ...input }).kind, result))
}

test("OTP fallback binds an existing local user and supports new emails", () => {
  const unknownEmail = { ...claims, emailVerified: false }
  assert.deepEqual(claudeLinkDecision(unknownEmail), {
    kind: "otp_required", email: claims.email, userId: undefined,
  })
  assert.deepEqual(claudeLinkDecision({ ...unknownEmail, localUser }), {
    kind: "otp_required", email: claims.email, userId: localUser.id,
  })
})

test("only ASCII email addresses participate in linking", () => {
  assert.equal(asciiEmail("A.B+test@EXAMPLE.invalid"), "a.b+test@example.invalid")
  assert.equal(asciiEmail("K@example.invalid"), null)
  assert.equal(asciiEmail("é@example.invalid"), null)
})

test("Claude is disabled by default and requires both credentials", () => {
  const credentials = { CLAUDE_OIDC_CLIENT_ID: "test", CLAUDE_OIDC_CLIENT_SECRET: "dummy" }
  assert.equal(getClaudeOAuthConfig(credentials), null)
  assert.equal(getClaudeOAuthConfig({ CLAUDE_SIGN_IN_ENABLED: "true", CLAUDE_OIDC_CLIENT_ID: "test" }), null)
  assert.equal(getClaudeOAuthConfig({ ...credentials, CLAUDE_SIGN_IN_ENABLED: "false" }), null)
  const enabled = { ...credentials, CLAUDE_SIGN_IN_ENABLED: "true" }
  const prod = "https://identity.anthropic.com/users/jwks.json"
  assert.equal(getClaudeOAuthConfig(enabled)?.jwksUrl, prod)
  const local = { ...enabled, VERCEL_ENV: "development", CLAUDE_OIDC_FIXTURE_PORT: "3417" }
  assert.equal(getClaudeOAuthConfig(local)?.jwksUrl, "http://127.0.0.1:3417/jwks")
  assert.equal(getClaudeOAuthConfig({ ...local, VERCEL: "1" })?.jwksUrl, prod)
})

test("callback errors use the UI contract and preserve the original destination", () => {
  for (const [input, result] of [
    ["access_denied", "access_denied"],
    ["state_mismatch", "invalid_callback"],
    ["issuer_missing", "invalid_callback"],
    ["issuer_mismatch", "invalid_callback"],
    ["invalid_code", "provider_error"],
    ["unable_to_get_user_info", "provider_error"],
    ["oauth_provider_not_found", "provider_error"],
    ["account_not_linked", "account_not_linked"],
    ["account_already_linked_to_different_user", "already_linked_other_user"],
  ]) {
    assert.equal(mapClaudeCallbackError(input), result)
    assert.equal(isClaudeAuthError(result), true)
  }
  const baseURL = "https://skillsboard.example/api/auth"
  const page = "/sign-up?returnTo=%2Finvite%2F123&state=state&client_id=client&error=signed&error_description=signed&claude_error=old#error"
  const destination = new URL(claudeErrorDestination(page, baseURL, "access_denied"))
  assert.equal(destination.pathname, "/sign-up")
  assert.equal(destination.searchParams.get("returnTo"), "/invite/123")
  assert.equal(destination.searchParams.get("state"), "state")
  assert.equal(destination.searchParams.get("client_id"), "client")
  assert.deepEqual(destination.searchParams.getAll("claude_error"), ["access_denied"])
  assert.deepEqual(destination.searchParams.getAll("error"), ["signed"])
  assert.equal(destination.searchParams.get("error_description"), "signed")
  assert.equal(destination.hash, "#error")
  assert.equal(
    claudeErrorDestination(`${baseURL}/error`, baseURL, "invalid_callback"),
    `${baseURL}/error?error=invalid_callback`,
  )
  assert.deepEqual(takeFrameworkError("/sign-in?error=signed&error=state_mismatch", baseURL), {
    code: "state_mismatch",
    page: "https://skillsboard.example/sign-in?error=signed",
  })
})
