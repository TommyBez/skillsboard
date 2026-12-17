import type { AnalyticsEventCapture } from "@/analytics/posthog/events"
import type { ClaudeAuthPage } from "@/lib/claude-auth/contract"

type ClaudeSuccessEvent = (
  | AnalyticsEventCapture<"user_signed_up">
  | AnalyticsEventCapture<"user_signed_in">
) & { distinctId: string }

export function claudeSuccessEvent({
  sessionUserId,
  createdUserId,
  page,
  returnTo,
}: {
  sessionUserId: string
  createdUserId?: string
  page?: ClaudeAuthPage
  returnTo: string
}): ClaudeSuccessEvent {
  if (sessionUserId === createdUserId) {
    return {
      event: "user_signed_up",
      distinctId: sessionUserId,
      properties: {
        method: "claude",
        page,
        signup_context: returnTo.startsWith("/invite/") ? "team_invitation" : "new_team",
      },
    }
  }

  return { event: "user_signed_in", distinctId: sessionUserId, properties: { method: "claude", page } }
}
