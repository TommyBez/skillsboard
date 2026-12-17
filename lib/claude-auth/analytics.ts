import { randomUUID } from "node:crypto"

import type { ClaudeAuthError, ClaudeAuthPage } from "@/lib/claude-auth/contract"
import { readPostHogAnonymousId } from "@/lib/posthog-anonymous-id"
import { capturePostHogEvent } from "@/lib/posthog-server"

export function captureClaudeFailure(
  reason: ClaudeAuthError,
  page: ClaudeAuthPage | undefined,
  getCookie: (name: string) => string | null | undefined,
) {
  if (!page) return
  const token = process.env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN
  const anonymousId = token && readPostHogAnonymousId(getCookie(`ph_${token}_posthog`))
  capturePostHogEvent({
    event: "claude_sign_in_failed",
    distinctId: anonymousId || randomUUID(),
    properties: { page, reason, $process_person_profile: false },
  })
}
