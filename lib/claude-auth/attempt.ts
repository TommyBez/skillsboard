import type { SignupContext } from "@/analytics/posthog/events"

const STORAGE_KEY = "claude_auth_attempt"

function storage() {
  try {
    return window.sessionStorage
  } catch {
    // Reading the property throws when the browser blocks site data.
    return null
  }
}

/** Claude sign-in leaves the page, so its outcome is reported by the next page load. */
export function rememberClaudeAttempt(signupContext: SignupContext) {
  storage()?.setItem(STORAGE_KEY, signupContext)
}

/** Reads the attempt once; a reload finds nothing, so no outcome is reported twice. */
export function takeClaudeAttempt(): SignupContext | null {
  const value = storage()?.getItem(STORAGE_KEY)
  storage()?.removeItem(STORAGE_KEY)
  return value === "new_team" || value === "team_invitation" ? value : null
}
