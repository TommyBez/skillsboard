export const CLAUDE_PROVIDER_ID = "claude"
export const CLAUDE_OTP_LINK_ERROR_HEADER = "x-claude-link-error"

/** The UI tracks the button click. The callback tracks Claude auth outcomes. */
export const CLAUDE_CLIENT_ANALYTICS_EVENT = "signup_form_submitted"
export const CLAUDE_PROVIDER_ERROR_FALLBACK = "/sign-in"

export const CLAUDE_AUTH_ERRORS = [
  "access_denied",
  "account_not_linked",
  "provider_error",
  "invalid_callback",
  "already_linked_other_user",
] as const

export type ClaudeAuthError = (typeof CLAUDE_AUTH_ERRORS)[number]
export const CLAUDE_OTP_LINK_ERRORS = [
  "provider_error",
  "already_linked_other_user",
  "intent_unavailable",
] as const
export type ClaudeOtpLinkError = (typeof CLAUDE_OTP_LINK_ERRORS)[number]

export function isClaudeOtpLinkError(value: unknown): value is ClaudeOtpLinkError {
  return CLAUDE_OTP_LINK_ERRORS.some((error) => error === value)
}
export type ClaudeAuthPage = "sign-in" | "sign-up"
export const CLAUDE_OTP_ATTEMPT_HEADER = "x-claude-otp-attempt"

export function isClaudeAuthError(value: unknown): value is ClaudeAuthError {
  return CLAUDE_AUTH_ERRORS.some((error) => error === value)
}

export function claudeAuthPage(url: string | undefined, baseURL: string): ClaudeAuthPage | undefined {
  if (!url) return
  const path = new URL(url, baseURL).pathname.replace(/\/$/, "")
  if (path === "/sign-in") return "sign-in"
  if (path === "/sign-up") return "sign-up"
}

/** Better Auth appends its `error` to the query as it was, so any before the last belong to the page. */
export function takeFrameworkError(location: string, baseURL: string) {
  const url = new URL(location, baseURL)
  const errors = url.searchParams.getAll("error")
  const code = errors.pop() ?? null
  url.searchParams.delete("error")
  for (const error of errors) url.searchParams.append("error", error)
  return { code, page: url.href }
}
