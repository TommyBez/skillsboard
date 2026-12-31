import { createMcpProtectedRequestHandler, requireMcpAuth } from "@better-auth/mcp"

export function createMcpAuthorization(resource: string, requiredScopes: readonly string[]) {
  // Use the same verifier and JSON-RPC challenge as requireMcpAuth. With no
  // Authorization header, verification stops before the issuer or JWKS is used.
  const challenge = createMcpProtectedRequestHandler({
    audience: resource,
    issuer: new URL("/api/auth", resource).href,
    requiredScopes,
  }, () => {
    throw new Error("MCP authorization header is required")
  })

  function rejectMissingAuthorization(request: Request): Promise<Response> | undefined {
    if (!request.headers.has("Authorization")) return challenge(request)
  }

  function protect(handler: Parameters<typeof requireMcpAuth>[1]) {
    return async (request: Request) => {
      // Importing auth initializes Better Auth and seeds its OAuth resource in
      // PostgreSQL. Only requests with an Authorization header reach this code.
      const { auth } = await import("@/lib/auth")
      return requireMcpAuth(auth, handler, { resource, requiredScopes })(request)
    }
  }

  return { rejectMissingAuthorization, protect }
}
