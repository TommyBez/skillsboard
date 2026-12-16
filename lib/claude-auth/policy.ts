import type { ClaudeAuthError } from "./contract"

const anthropicEndpoints = {
  issuer: "https://identity.anthropic.com/users",
  authorizationUrl: "https://auth.claude.com/oauth/authorize",
  tokenUrl: "https://auth.claude.com/v1/oauth/token",
  jwksUrl: "https://identity.anthropic.com/users/jwks.json",
}

export function getClaudeOAuthConfig(env: NodeJS.ProcessEnv = process.env) {
  const clientId = env.CLAUDE_OIDC_CLIENT_ID?.trim()
  const clientSecret = env.CLAUDE_OIDC_CLIENT_SECRET?.trim()
  if (env.CLAUDE_SIGN_IN_ENABLED !== "true" || !clientId || !clientSecret) return null

  // The fake issuer is available only in a local process. Deployments use Anthropic.
  const testPort = env.CLAUDE_OIDC_FIXTURE_PORT
  const localFixture =
    !env.VERCEL && (env.VERCEL_ENV ?? env.NODE_ENV) === "development" && testPort && /^\d{1,5}$/.test(testPort) &&
    Number(testPort) > 0 && Number(testPort) <= 65535
  const issuer = `http://127.0.0.1:${testPort}`
  const endpoints = localFixture ? {
    issuer,
    authorizationUrl: `${issuer}/authorize`,
    tokenUrl: `${issuer}/token`,
    jwksUrl: `${issuer}/jwks`,
  } : anthropicEndpoints
  return { clientId, clientSecret, ...endpoints }
}

export function asciiEmail(email: string | undefined) {
  return email && /^[\x21-\x7e]+$/.test(email) ? email.toLowerCase() : null
}

type LinkDecision =
  | { kind: "owned" | "auto_link"; userId: string }
  | { kind: "otp_required"; email: string; userId?: string }
  | { kind: "new_user" | "conflict" | "invalid_email" }

export function claudeLinkDecision({
  ownerId,
  selectedUserId,
  email,
  emailVerified,
  localUser,
}: {
  ownerId?: string
  selectedUserId?: string
  email: string | null
  emailVerified: boolean
  localUser?: { id: string; emailVerified: boolean }
}): LinkDecision {
  if (ownerId) {
    return selectedUserId && selectedUserId !== ownerId
      ? { kind: "conflict" }
      : { kind: "owned", userId: ownerId }
  }
  if (!email || (selectedUserId && localUser?.id !== selectedUserId)) {
    return { kind: "invalid_email" }
  }
  if (!emailVerified || localUser?.emailVerified === false) {
    return { kind: "otp_required", email, userId: localUser?.id }
  }
  return localUser ? { kind: "auto_link", userId: localUser.id } : { kind: "new_user" }
}

export function mapClaudeCallbackError(code: string | null): ClaudeAuthError {
  switch (code) {
    case "access_denied":
    case "account_not_linked":
      return code
    case "account_already_linked_to_different_user":
    case "already_linked_other_user":
      return "already_linked_other_user"
    case "state_not_found":
    case "state_mismatch":
    case "state_invalid":
    case "issuer_missing":
    case "issuer_mismatch":
    case "nonce_binding_missing":
    case "no_code":
    case "no_callback_url":
    case "invalid_callback_request":
    case "invalid_callback":
      return "invalid_callback"
    default:
      return "provider_error"
  }
}
