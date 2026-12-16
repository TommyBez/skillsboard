import type { ClaudeAuthError } from "./contract"

const discoveryUrl = "https://identity.anthropic.com/users/.well-known/openid-configuration"

export function getClaudeOAuthConfig(env: NodeJS.ProcessEnv = process.env) {
  const clientId = env.CLAUDE_OIDC_CLIENT_ID?.trim()
  const clientSecret = env.CLAUDE_OIDC_CLIENT_SECRET?.trim()
  if (env.CLAUDE_SIGN_IN_ENABLED !== "true" || !clientId || !clientSecret) return null

  // The fake issuer is available only in a local process. Deployments use Anthropic.
  const testPort = env.CLAUDE_OIDC_FIXTURE_PORT
  const localFixture =
    !env.VERCEL && (env.VERCEL_ENV ?? env.NODE_ENV) === "development" && testPort && /^\d{1,5}$/.test(testPort) &&
    Number(testPort) > 0 && Number(testPort) <= 65535
  return {
    clientId,
    clientSecret,
    discoveryUrl: localFixture
      ? `http://127.0.0.1:${testPort}/.well-known/openid-configuration`
      : discoveryUrl,
  }
}

export function asciiEmail(email: string | undefined) {
  return email && /^[\x21-\x7e]+$/.test(email) ? email.toLowerCase() : null
}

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
  localUser?: { emailVerified: boolean }
}) {
  if (ownerId) return selectedUserId && selectedUserId !== ownerId ? "conflict" : "owned"
  if (!email) return "invalid_email"
  if (localUser?.emailVerified && emailVerified) return "auto_link"
  if (selectedUserId || localUser) return "otp_required"
  return "new_user"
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
