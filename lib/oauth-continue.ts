import { claudeErrorParam, SIGNED_NAMES_PARAM } from "@/lib/claude-auth/contract"

type Params = Record<string, string | string[] | undefined>

const signedNames = (params: Params) => [params[SIGNED_NAMES_PARAM] ?? []].flat()

/** The Claude failure this page was opened with, never a parameter the MCP client signed. */
export function getClaudeErrorParam(params: Params) {
  return params[claudeErrorParam(signedNames(params))]
}

function buildOAuthQuery(params: Params): URLSearchParams | null {
  const signed = signedNames(params)
  // Removing a signed parameter would break the request, even one that shares a name with ours.
  const ours = ["returnTo", claudeErrorParam(signed)].filter((name) => !signed.includes(name))
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || ours.includes(key)) continue
    for (const item of [value].flat()) query.append(key, item)
  }

  if (!query.get("client_id") || !query.get("response_type")) return null
  return query
}

/** Rebuild the authorize URL so sign-in can resume an MCP/OAuth request. */
export function getOAuthAuthorizeContinuePath(params: Params): string | null {
  const query = buildOAuthQuery(params)
  return query ? `/api/auth/oauth2/authorize?${query.toString()}` : null
}

/** Preserve OAuth query params when switching between sign-in and sign-up. */
export function getOAuthQueryString(params: Params): string | null {
  const query = buildOAuthQuery(params)
  if (!query) return null
  const serialized = query.toString()
  return serialized.length > 0 ? serialized : null
}
