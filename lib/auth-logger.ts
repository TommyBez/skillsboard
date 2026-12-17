import type { Logger } from "@better-auth/core/env"
import { DatabaseError } from "pg"

const knownErrorNames = new Set([
  "AbortError", "APIError", "BetterAuthError", "DatabaseError", "Error", "SyntaxError",
  "TimeoutError", "TypeError", "ZodError", "error",
])

export function authErrorDiagnostics(error: unknown) {
  if (!(error instanceof Error)) return { name: "UnknownError" }
  const databaseError = error instanceof DatabaseError
    ? error
    : error.cause instanceof DatabaseError ? error.cause : undefined
  const name = knownErrorNames.has(error.name) ? error.name : "Error"
  const code = databaseError?.code
  return code && /^[0-9A-Z]{5}$/.test(code) ? { name, code } : { name }
}

const diagnosticLabels = new Map([
  [
    "[better-auth] Warning: your BETTER_AUTH_SECRET appears low-entropy. Use a randomly generated secret for production.",
    "Auth secret has low entropy",
  ],
  [
    "[better-auth] Warning: the current secret appears low-entropy. Use a randomly generated secret for production.",
    "Auth secret has low entropy",
  ],
  [
    "[better-auth] Warning: your BETTER_AUTH_SECRET should be at least 32 characters long for adequate security. Generate one with `npx auth secret` or `openssl rand -base64 32`.",
    "Auth secret is shorter than 32 characters",
  ],
  ["Auth request failed", "Auth request failed"],
  ["Failed to parse state", "OAuth state validation failed"],
  ["Unable to create OAuth user", "OAuth user creation failed"],
  ["Claude token response JSON is invalid", "Claude token response JSON is invalid"],
  ["Claude token response shape is invalid", "Claude token response shape is invalid"],
  ["Unable to read Claude token response", "Claude token response failed"],
  ["Unable to resolve the Claude profile", "Claude profile lookup failed"],
  ["Unable to complete Claude callback", "Claude callback completion failed"],
  ["Claude OAuth callback failed", "Claude callback failed"],
  ["Unable to finalize Claude account after OTP", "Claude OTP link failed"],
])

export const authLogger = {
  log(level, message, ...args: unknown[]) {
    const category = diagnosticLabels.get(message) ?? "Diagnostic"
    const errors = args.filter((arg) => arg instanceof Error).map(authErrorDiagnostics)
    console[level](`[Better Auth] ${category}`, ...errors)
  },
} satisfies Logger
