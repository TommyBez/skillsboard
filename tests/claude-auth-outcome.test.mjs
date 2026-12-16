import assert from "node:assert/strict"
import test from "node:test"
import { DatabaseError } from "pg"
import { isClaudeOtpLinkError } from "../lib/claude-auth/contract.ts"
import { claudeErrorDiagnostics, readClaudeTokenResponse } from "../lib/claude-auth/errors.ts"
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
  assert.deepEqual(claudeErrorDiagnostics(database), { name: "error", code: "57014" })
  const wrapped = new Error("sensitive query", { cause: database })
  assert.deepEqual(claudeErrorDiagnostics(wrapped), { name: "Error", code: "57014" })
  const malformedToken = new SyntaxError("sensitive token response")
  assert.deepEqual(claudeErrorDiagnostics(malformedToken), { name: "SyntaxError" })
  malformedToken.name = "sensitive@example.invalid"
  assert.deepEqual(claudeErrorDiagnostics(malformedToken), { name: "Error" })
})

test("malformed Claude token responses cannot disclose their body or original error", async (t) => {
  const marker = "CLAUDE_FIXTURE_TOKEN_BODY_MUST_NOT_BE_LOGGED"
  const logger = t.mock.method(console, "error", () => undefined)
  for (const body of [marker, JSON.stringify([marker])]) {
    await assert.rejects(readClaudeTokenResponse(new Response(body)), (error) => {
      assert.equal(error.message, "Invalid Claude token response")
      assert.equal(error.cause, undefined)
      return true
    })
  }
  assert.deepEqual(logger.mock.calls.map(({ arguments: args }) => args), [
    ["Unable to read Claude token response", { name: "SyntaxError" }],
    ["Unable to read Claude token response", { name: "ZodError" }],
  ])
})

test("only the OTP result contract recognizes an expired or consumed intent", () => {
  assert.equal(isClaudeOtpLinkError("intent_unavailable"), true)
  assert.equal(isClaudeOtpLinkError("account_not_linked"), false)
})
