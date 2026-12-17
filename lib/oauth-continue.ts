import { CLAUDE_ERROR_PARAM } from "@/lib/claude-auth/contract"

function buildOAuthQuery(
  params: Record<string, string | string[] | undefined>,
): URLSearchParams | null {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    // Ours. Anything else may be covered by the signature on the MCP client's request.
    if (key === "returnTo" || key === CLAUDE_ERROR_PARAM) continue
    if (value === undefined) continue
    for (const item of [value].flat()) query.append(key, item)
  }

  if (!query.get("client_id") || !query.get("response_type")) return null
  return query
}

/** Rebuild the authorize URL so sign-in can resume an MCP/OAuth request. */
export function getOAuthAuthorizeContinuePath(
  params: Record<string, string | string[] | undefined>,
): string | null {
  const query = buildOAuthQuery(params)
  return query ? `/api/auth/oauth2/authorize?${query.toString()}` : null
}

/** Preserve OAuth query params when switching between sign-in and sign-up. */
export function getOAuthQueryString(
  params: Record<string, string | string[] | undefined>,
): string | null {
  const query = buildOAuthQuery(params)
  if (!query) return null
  const serialized = query.toString()
  return serialized.length > 0 ? serialized : null
}
