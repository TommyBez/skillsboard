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

export const authLogger = {
  log(level, _message, ...args: unknown[]) {
    const errors = args.filter((arg) => arg instanceof Error).map(authErrorDiagnostics)
    console[level]("[Better Auth] Diagnostic", ...errors)
  },
} satisfies Logger
