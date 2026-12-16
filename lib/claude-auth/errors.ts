import { getOAuth2Tokens } from "better-auth/oauth2"
import { z } from "zod"
import { DatabaseError } from "pg"

const knownErrorNames = new Set([
  "AbortError", "DatabaseError", "Error", "SyntaxError", "TimeoutError", "TypeError", "ZodError", "error",
])

export function claudeErrorDiagnostics(error: unknown) {
  if (!(error instanceof Error)) return { name: "UnknownError" }
  const databaseError = error instanceof DatabaseError
    ? error
    : error.cause instanceof DatabaseError ? error.cause : undefined
  const name = knownErrorNames.has(error.name) ? error.name : "Error"
  const code = databaseError?.code
  return code && /^[0-9A-Z]{5}$/.test(code) ? { name, code } : { name }
}

export async function readClaudeTokenResponse(response: Response) {
  try {
    return getOAuth2Tokens(z.record(z.string(), z.unknown()).parse(await response.json()))
  } catch (error) {
    console.error("Unable to read Claude token response", claudeErrorDiagnostics(error))
    throw new Error("Invalid Claude token response")
  }
}
