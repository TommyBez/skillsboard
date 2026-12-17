import assert from "node:assert/strict"
import test from "node:test"
import { DatabaseError } from "pg"
import { runWithEndpointContext } from "@better-auth/core/context"
import { createLogger } from "@better-auth/core/env"
import { authErrorDiagnostics, authLogger } from "../lib/auth-logger.ts"
import { isClaudeOtpLinkError } from "../lib/claude-auth/contract.ts"
import { readClaudeTokenResponse } from "../lib/claude-auth/errors.ts"
import { suppressClaudeAnalytics } from "../lib/claude-auth/privacy.ts"
import { claudeSuccessEvent } from "../lib/claude-auth/outcome.ts"

test("only the user created in this Claude callback produces a signup event", () => {
  const sessionUserId = "test-user"
  assert.deepEqual(claudeSuccessEvent({
    sessionUserId, createdUserId: sessionUserId, page: "sign-in", returnTo: "/invite/test",
  }), {
    event: "user_signed_up",
    distinctId: sessionUserId,
    properties: { method: "claude", page: "sign-in", signup_context: "team_invitation" },
  })

  assert.deepEqual(claudeSuccessEvent({
    sessionUserId, createdUserId: sessionUserId, page: "sign-up", returnTo: "/library",
  }).properties, { method: "claude", page: "sign-up", signup_context: "new_team" })

  for (const createdUserId of [undefined, "different-user"]) {
    assert.deepEqual(claudeSuccessEvent({
      sessionUserId, createdUserId, page: "sign-up", returnTo: "/library",
    }), {
      event: "user_signed_in",
      distinctId: sessionUserId,
      properties: { method: "claude", page: "sign-up" },
    })
  }
})

test("Claude error diagnostics expose names and Postgres codes only", () => {
  const database = new DatabaseError("sensitive database detail", 0, "error")
  database.code = "57014"
  database.detail = "sensitive database content"
  assert.deepEqual(authErrorDiagnostics(database), { name: "error", code: "57014" })
  const wrapped = new Error("sensitive query", { cause: database })
  assert.deepEqual(authErrorDiagnostics(wrapped), { name: "Error", code: "57014" })
  const malformedToken = new SyntaxError("sensitive token response")
  assert.deepEqual(authErrorDiagnostics(malformedToken), { name: "SyntaxError" })
  malformedToken.name = "sensitive@example.invalid"
  assert.deepEqual(authErrorDiagnostics(malformedToken), { name: "Error" })
})

test("malformed Claude token responses cannot disclose their body or original error", async (t) => {
  const marker = "CLAUDE_FIXTURE_TOKEN_BODY_MUST_NOT_BE_LOGGED"
  const logger = t.mock.method(console, "error", () => undefined)
  await runWithEndpointContext({ context: { logger: createLogger(authLogger) } }, async () => {
    for (const body of [marker, JSON.stringify([marker])]) {
      await assert.rejects(readClaudeTokenResponse(new Response(body)), (error) => {
        assert.equal(error.message, "Invalid Claude token response")
        assert.equal(error.cause, undefined)
        return true
      })
    }
  })
  assert.deepEqual(logger.mock.calls.map(({ arguments: args }) => args), [
    ["[Better Auth] Diagnostic", { name: "SyntaxError" }],
    ["[Better Auth] Diagnostic", { name: "ZodError" }],
  ])
})

test("only the OTP result contract recognizes an expired or consumed intent", () => {
  assert.equal(isClaudeOtpLinkError("intent_unavailable"), true)
  assert.equal(isClaudeOtpLinkError("account_not_linked"), false)
})


test("the native auth logger drops messages, state, email, token and error details", (t) => {
  const sink = t.mock.method(console, "error", () => undefined)
  const logger = createLogger(authLogger)
  const oauthState = Object.assign(new Error("oauth-state-123"), {
    name: "BetterAuthError", details: { state: "oauth-state-123" },
  })
  const duplicate = new DatabaseError("test@example.invalid", 0, "error")
  duplicate.code = "23505"
  duplicate.detail = "test@example.invalid"
  logger.error("oauth-state-123", oauthState, { token: "secret-token" })
  logger.error("test@example.invalid", duplicate)
  assert.deepEqual(sink.mock.calls.map(({ arguments: args }) => args), [
    ["[Better Auth] Diagnostic", { name: "BetterAuthError" }],
    ["[Better Auth] Diagnostic", { name: "error", code: "23505" }],
  ])
})

test("Claude analytics honor DNT and GPC on the current request or an earlier step", () => {
  assert.equal(suppressClaudeAnalytics(new Headers({ DNT: "1" })), true)
  assert.equal(suppressClaudeAnalytics(new Headers({ "Sec-GPC": "1" })), true)
  assert.equal(suppressClaudeAnalytics(new Headers({ DNT: "0", "Sec-GPC": "0" }), true), true)
  assert.equal(suppressClaudeAnalytics(new Headers({ DNT: "0", "Sec-GPC": "0" })), false)
  assert.equal(suppressClaudeAnalytics(undefined), false)
})
