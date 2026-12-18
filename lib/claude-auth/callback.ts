import "server-only"

import { runWithRequestState } from "@better-auth/core/context"
import { getOAuthState, isAPIError } from "better-auth/api"
import type { NextRequest } from "next/server"

import { auth } from "@/lib/auth"
import { authLogger } from "@/lib/auth-logger"
import { getAuthBaseUrl } from "@/lib/auth-environment"
import { captureClaudeFailure } from "@/lib/claude-auth/analytics"
import {
  CLAUDE_PROVIDER_ERROR_FALLBACK,
  CLAUDE_PROVIDER_ID,
  claudeAuthPage,
} from "@/lib/claude-auth/contract"
import { claudeErrorDestination } from "@/lib/claude-auth/entry-result"
import { isClaudeSignInEnabled } from "@/lib/claude-auth/plugin"
import { suppressClaudeAnalytics } from "@/lib/claude-auth/privacy"

export function withClaudeCallbackErrorRedirect(
  request: NextRequest,
  handle: (request: Request) => Promise<Response>,
) {
  const path = request.nextUrl.pathname.replace(/\/$/, "")
  if (path !== `/api/auth/callback/${CLAUDE_PROVIDER_ID}` || !isClaudeSignInEnabled()) {
    return handle(request)
  }

  // Keep the framework's validated state available if its router returns a 500.
  return runWithRequestState(new WeakMap(), async () => {
    try {
      const response = await handle(request)
      if (response.status < 500) return response
      console.error("[Better Auth] Claude callback returned an HTTP error", response.status)
    } catch (error) {
      if (isAPIError(error) && error.statusCode < 500) throw error
      authLogger.log("error", "Claude OAuth callback failed", error)
    }
    const baseURL = getAuthBaseUrl() ?? request.nextUrl.origin
    const state = await getOAuthState()
    const claudeState = state?.serverContext?.provider === CLAUDE_PROVIDER_ID ? state : null
    const errorURL = claudeState?.errorURL ?? CLAUDE_PROVIDER_ERROR_FALLBACK
    if (claudeState && !suppressClaudeAnalytics(request.headers, claudeState.serverContext?.claudeAnalyticsOptOut)) {
      captureClaudeFailure("provider_error", claudeAuthPage(errorURL, baseURL),
        (name) => request.cookies.get(name)?.value)
    }
    const { secret } = await auth.$context
    const location = await claudeErrorDestination(errorURL, baseURL, { error: "provider_error" }, secret)
    return new Response(null, { status: 302, headers: { location, "cache-control": "no-store" } })
  })
}
