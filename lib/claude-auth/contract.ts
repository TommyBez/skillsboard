export const CLAUDE_PROVIDER_ID = "claude"
export const CLAUDE_ERROR_PARAM = "error"
export const CLAUDE_OTP_LINK_ERROR_HEADER = "x-claude-link-error"

export const CLAUDE_AUTH_ERRORS = [
  "access_denied",
  "account_not_linked",
  "provider_error",
  "invalid_callback",
  "already_linked_other_user",
] as const

export type ClaudeAuthError = (typeof CLAUDE_AUTH_ERRORS)[number]
export type ClaudeOtpLinkError = Extract<ClaudeAuthError, "provider_error" | "already_linked_other_user">
export type ClaudeAuthPage = "sign-in" | "sign-up"
export type ClaudeOtpPrefill = Readonly<{ email: string }>

export function isClaudeAuthError(value: unknown): value is ClaudeAuthError {
  return CLAUDE_AUTH_ERRORS.some((error) => error === value)
}

export function claudeErrorDestination(
  destination: string,
  baseURL: string,
  error: ClaudeAuthError,
) {
  const url = new URL(destination, baseURL)
  url.searchParams.set(CLAUDE_ERROR_PARAM, error)
  url.searchParams.delete("error_description")
  return url.href
}
