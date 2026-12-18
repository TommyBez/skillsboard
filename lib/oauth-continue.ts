import { verifyOAuthQueryParams } from "@better-auth/oauth-provider"

const SIGNED_NAMES_PARAM = "ba_param"

type Params = Record<string, string | string[] | undefined>

export function toSearchParams(params: Params) {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue
    for (const item of [value].flat()) query.append(key, item)
  }
  return query
}

/** Only expose the parameter names after Better Auth verifies the projection. */
export async function readSignedOAuthQuery(params: URLSearchParams, secret: string) {
  const signedNames = new Set(params.getAll(SIGNED_NAMES_PARAM))
  if (!params.has("sig") || !signedNames.has(SIGNED_NAMES_PARAM)) return null

  const query = new URLSearchParams()
  for (const [name, value] of params) {
    if (name === "sig" || signedNames.has(name)) query.append(name, value)
  }
  return await verifyOAuthQueryParams(query.toString(), secret) ? query : null
}

export function isOAuthAuthorizeRequest(query: URLSearchParams) {
  return !!(query.get("client_id") && query.get("response_type"))
}
