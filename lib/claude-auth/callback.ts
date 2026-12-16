import "server-only"

import { runWithRequestState } from "@better-auth/core/context"
import { getOAuthState, isAPIError } from "better-auth/api"
import type { NextRequest } from "next/server"

import { getAuthBaseUrl } from "@/lib/auth-environment"
import { captureClaudeFailure, claudeAuthPage } from "@/lib/claude-auth/analytics"
import { CLAUDE_PROVIDER_ERROR_FALLBACK, CLAUDE_PROVIDER_ID, claudeErrorDestination } from "@/lib/claude-auth/contract"
import { claudeErrorDiagnostics } from "@/lib/claude-auth/errors"
import { isClaudeSignInEnabled } from "@/lib/claude-auth/plugin"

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
      console.error("Claude OAuth callback failed")
    } catch (error) {
      if (isAPIError(error) && error.statusCode < 500) throw error
      console.error("Claude OAuth callback failed", claudeErrorDiagnostics(error))
    }
    const baseURL = getAuthBaseUrl() ?? request.nextUrl.origin
    const state = await getOAuthState()
    const errorURL = (state?.serverContext?.provider === CLAUDE_PROVIDER_ID ? state.errorURL : undefined) ??
      CLAUDE_PROVIDER_ERROR_FALLBACK
    captureClaudeFailure("provider_error", claudeAuthPage(errorURL, baseURL),
      (name) => request.cookies.get(name)?.value)
    const location = claudeErrorDestination(errorURL, baseURL, "provider_error")
    return new Response(null, { status: 302, headers: { location, "cache-control": "no-store" } })
  })
}
