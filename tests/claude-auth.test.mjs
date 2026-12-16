import assert from "node:assert/strict"
import test from "node:test"
import { claudeErrorDestination, isClaudeAuthError } from "../lib/claude-auth/contract.ts"
import {
  asciiEmail,
  claudeLinkDecision,
  getClaudeOAuthConfig,
  mapClaudeCallbackError,
} from "../lib/claude-auth/policy.ts"

const localUser = { emailVerified: true }
const claims = { email: "person@example.invalid", emailVerified: true }

for (const [label, input, result] of [
  ["sub owner wins", { ownerId: "owner", localUser }, "owned"],
  ["new subject and email", {}, "new_user"],
  ["both emails verified", { localUser }, "auto_link"],
  ["provider email unverified", { localUser, emailVerified: false }, "otp_required"],
  ["local email unverified", { localUser: { emailVerified: false } }, "otp_required"],
  ["subject belongs to someone else", { ownerId: "owner", selectedUserId: "other" }, "conflict"],
  ["same owner linking again", { ownerId: "owner", selectedUserId: "owner" }, "owned"],
  ["new subject with Unicode email", { email: null }, "invalid_email"],
  ["existing subject with Unicode email", { email: null, ownerId: "owner" }, "owned"],
]) {
  test(label, () => assert.equal(claudeLinkDecision({ ...claims, ...input }), result))
}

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
  const prod = "https://identity.anthropic.com/users/.well-known/openid-configuration"
  assert.equal(getClaudeOAuthConfig(enabled)?.discoveryUrl, prod)
  const local = { ...enabled, VERCEL_ENV: "development", CLAUDE_OIDC_FIXTURE_PORT: "3417" }
  assert.equal(getClaudeOAuthConfig(local)?.discoveryUrl, "http://127.0.0.1:3417/.well-known/openid-configuration")
  assert.equal(getClaudeOAuthConfig({ ...local, VERCEL: "1" })?.discoveryUrl, prod)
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
  const page = "/sign-up?returnTo=%2Finvite%2F123&state=state&client_id=client&error=old#error"
  const destination = new URL(claudeErrorDestination(page, "https://skillsboard.example/api/auth", "access_denied"))
  assert.equal(destination.pathname, "/sign-up")
  assert.equal(destination.searchParams.get("returnTo"), "/invite/123")
  assert.equal(destination.searchParams.get("state"), "state")
  assert.equal(destination.searchParams.get("client_id"), "client")
  assert.deepEqual(destination.searchParams.getAll("error"), ["access_denied"])
  assert.equal(destination.hash, "#error")
})
