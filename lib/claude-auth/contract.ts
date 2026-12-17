export const CLAUDE_PROVIDER_ID = "claude"
export const CLAUDE_OTP_LINK_ERROR_HEADER = "x-claude-link-error"

/** The UI tracks the button click. The callback tracks Claude auth outcomes. */
export const CLAUDE_CLIENT_ANALYTICS_EVENT = "signup_form_submitted"
export const CLAUDE_PROVIDER_ERROR_FALLBACK = "/sign-in"
const BETTER_AUTH_ERROR_PATH = "/api/auth/error"
/** Where Better Auth lists the names of the parameters its signature covers. */
export const SIGNED_NAMES_PARAM = "ba_param"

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
export type ClaudeOtpPrefill = Readonly<{ email: string }>

export function isClaudeAuthError(value: unknown): value is ClaudeAuthError {
  return CLAUDE_AUTH_ERRORS.some((error) => error === value)
}

export function claudeAuthPage(url: string | undefined, baseURL: string): ClaudeAuthPage | undefined {
  if (!url) return
  const path = new URL(url, baseURL).pathname.replace(/\/$/, "")
  if (path === "/sign-in") return "sign-in"
  if (path === "/sign-up") return "sign-up"
}

/**
 * The query parameter that carries a Claude failure to a page. Better Auth signs
 * whatever an MCP client sends and lists the names in `ba_param`, so no fixed
 * name is safe: this one is never on that list, and can be set and removed freely.
 */
export function claudeErrorParam(signedNames: readonly string[]) {
  let name = "claude_error"
  while (signedNames.includes(name)) name += "_"
  return name
}

export function claudeErrorDestination(
  destination: string,
  baseURL: string,
  error: ClaudeAuthError,
) {
  const url = new URL(destination, baseURL)
  const param = url.pathname === BETTER_AUTH_ERROR_PATH
    ? "error"
    : claudeErrorParam(url.searchParams.getAll(SIGNED_NAMES_PARAM))
  url.searchParams.set(param, error)
  return url.href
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
