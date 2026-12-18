import "server-only"

import { headers } from "next/headers"

import { auth } from "@/lib/auth"
import type { ClaudeOtpAttemptId } from "@/lib/claude-auth/entry-result"
import { isClaudeSignInEnabled } from "@/lib/claude-auth/plugin"

export { isClaudeSignInEnabled }

export async function readClaudeOtpPrefill(attemptId: ClaudeOtpAttemptId) {
  if (!isClaudeSignInEnabled()) return null
  return auth.api.readClaudeOtpPrefill({ headers: await headers(), query: { attemptId } })
}
