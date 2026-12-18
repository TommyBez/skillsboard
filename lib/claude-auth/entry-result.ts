import { signJWT, verifyJWT } from "better-auth/crypto"
import { z } from "zod"

import { CLAUDE_AUTH_ERRORS } from "./contract"
import { readSignedOAuthQuery } from "@/lib/oauth-continue"

export const claudeOtpAttemptId = z.uuid().brand<"ClaudeOtpAttemptId">()
export type ClaudeOtpAttemptId = z.infer<typeof claudeOtpAttemptId>

const entryResult = z.discriminatedUnion("error", [
  z.object({ error: z.literal("account_not_linked"), attemptId: claudeOtpAttemptId }),
  z.object({ error: z.enum(CLAUDE_AUTH_ERRORS).exclude(["account_not_linked"]) }),
])
type EntryResult = z.infer<typeof entryResult>

const purpose = "claude-auth-entry"
export const CLAUDE_ENTRY_TTL = 1800

function errorParam(signedQuery: URLSearchParams | null) {
  let name = "claude_error"
  while (signedQuery?.has(name)) name += "_"
  return name
}

export async function claudeErrorDestination(
  destination: string,
  baseURL: string,
  result: EntryResult,
  secret: string,
) {
  const url = new URL(destination, baseURL)
  const signedQuery = await readSignedOAuthQuery(url.searchParams, secret)
  if (url.searchParams.has("sig") && !signedQuery) return url.href
  if (url.pathname === "/api/auth/error") {
    if (!signedQuery?.has("error")) url.searchParams.set("error", result.error)
  } else {
    const token = await signJWT({ ...result, purpose }, secret, CLAUDE_ENTRY_TTL)
    url.searchParams.set(errorParam(signedQuery), token)
  }
  return url.href
}

export async function readClaudeEntryResult(
  params: URLSearchParams,
  signedQuery: URLSearchParams | null,
  secret: string,
): Promise<EntryResult | null> {
  if (params.has("sig") && !signedQuery) return null
  const tokens = params.getAll(errorParam(signedQuery))
  if (tokens.length !== 1) return null
  const claims = await verifyJWT(tokens[0], secret)
  if (claims?.purpose !== purpose) return null
  return entryResult.safeParse(claims).data ?? null
}
