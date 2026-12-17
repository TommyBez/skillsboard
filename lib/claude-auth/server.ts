import "server-only"

import { headers } from "next/headers"

import { auth } from "@/lib/auth"
import { isClaudeSignInEnabled } from "@/lib/claude-auth/plugin"

export { isClaudeSignInEnabled }

export async function readClaudeOtpPrefill() {
  if (!isClaudeSignInEnabled()) return null
  return auth.api.readClaudeOtpPrefill({ headers: await headers() })
}
