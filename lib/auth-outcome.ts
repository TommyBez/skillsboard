import type { AnalyticsEventCapture, AuthMethod, SignupContext } from "@/analytics/posthog/events"
import { captureAnalyticsEvent } from "@/lib/analytics-client"
import { authClient } from "@/lib/auth-client"
import { syncPostHogIdentity } from "@/lib/posthog-client"

const NEW_USER_WINDOW_MS = 2 * 60 * 1000

interface AuthenticatedUser {
  id?: unknown
  createdAt?: unknown
}

/** Sign-in and sign-up share their endpoints; this is only for which event to emit. */
function isNewlyCreatedUser(user: AuthenticatedUser | null): boolean {
  if (!user?.createdAt) return false
  const createdAtMs = new Date(user.createdAt as string | Date).getTime()
  if (Number.isNaN(createdAtMs)) return false
  return Date.now() - createdAtMs < NEW_USER_WINDOW_MS
}

export function authOutcomeEvent(
  user: AuthenticatedUser | null,
  method: AuthMethod,
  signupContext: SignupContext,
): AnalyticsEventCapture<"user_signed_up" | "user_signed_in"> {
  return isNewlyCreatedUser(user)
    ? { event: "user_signed_up", properties: { method, signup_context: signupContext } }
    : { event: "user_signed_in", properties: { method } }
}

export async function captureAuthOutcome(
  user: AuthenticatedUser | null,
  method: AuthMethod,
  signupContext: SignupContext,
) {
  if (user?.id) await syncPostHogIdentity({ userId: String(user.id) })
  const { event, properties } = authOutcomeEvent(user, method, signupContext)
  captureAnalyticsEvent(event, properties, { send_instantly: true })
}

/** A session on the page Claude returned to is what confirms the sign-in. */
export async function captureClaudeOutcome(signupContext: SignupContext) {
  const { data } = await authClient.getSession()
  if (data?.user) await captureAuthOutcome(data.user, "claude", signupContext)
}
