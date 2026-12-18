import Link from "next/link"
import { redirect } from "next/navigation"
import { connection } from "next/server"
import { Suspense } from "react"

import { AuthForm, type ClaudeEntry } from "@/components/auth-form"
import { PrivateEmail } from "@/components/private-email"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { auth } from "@/lib/auth"
import { getDeploymentEnvironment } from "@/lib/auth-environment"
import type { ClaudeAuthPage } from "@/lib/claude-auth/contract"
import { readClaudeEntryResult, type ClaudeOtpAttemptId } from "@/lib/claude-auth/entry-result"
import { isClaudeSignInEnabled, readClaudeOtpPrefill } from "@/lib/claude-auth/server"
import { isOAuthAuthorizeRequest, readSignedOAuthQuery, toSearchParams } from "@/lib/oauth-continue"
import { isInvitationPath, safeReturnTo } from "@/lib/safe-return-to"
import { getSession } from "@/lib/session"

interface AuthEntryProps {
  mode: ClaudeAuthPage
  searchParams: Promise<Record<string, string | string[] | undefined>>
}

async function readClaudeEntry(params: URLSearchParams, signedQuery: URLSearchParams | null, secret: string): Promise<ClaudeEntry | null> {
  if (!isClaudeSignInEnabled()) return null
  const entry = await readClaudeEntryResult(params, signedQuery, secret)
  if (entry?.result.error === "account_not_linked") {
    return { ...entry.result, parameter: entry.parameter, prefillEmail: await readPrefillEmail(entry.result.attemptId) }
  }
  return { error: entry?.result.error ?? null }
}

/** A failed prefill read must leave the OTP form usable. */
async function readPrefillEmail(attemptId: ClaudeOtpAttemptId) {
  try {
    return await readClaudeOtpPrefill(attemptId)
  } catch {
    console.error("Unable to read the Claude email prefill")
    return null
  }
}

export async function AuthEntry({ mode, searchParams }: AuthEntryProps) {
  const [session, params, { secret }] = await Promise.all([getSession(), searchParams, auth.$context])
  const query = toSearchParams(params)
  const signedQuery = await readSignedOAuthQuery(query, secret)
  const oauthQuery = signedQuery?.toString() ?? null
  const oauthContinue = signedQuery && isOAuthAuthorizeRequest(signedQuery) ? `/api/auth/oauth2/authorize?${oauthQuery}` : null
  const returnTo = safeReturnTo(typeof params.returnTo === "string" ? params.returnTo : undefined)

  if (session?.user) {
    if (oauthContinue) redirect(oauthContinue)
    // Only an invitation waits for Continue; any other page was the visitor's own.
    if (!isInvitationPath(returnTo)) redirect(returnTo)
    return (
      <div className="grid gap-5 border-t border-border pt-6">
        <p className="text-sm leading-relaxed text-muted-foreground">
          You’re signed in as <PrivateEmail className="font-medium text-foreground">{session.user.email}</PrivateEmail>.
        </p>
        <Button size="lg" className="h-12 rounded-[16px]" nativeButton={false} render={<Link href={returnTo} />}>
          Continue to invitation
        </Button>
      </div>
    )
  }

  return (
    <AuthForm
      mode={mode}
      returnTo={returnTo}
      continueHref={oauthContinue}
      oauthQuery={oauthQuery}
      acceptAnyOtp={getDeploymentEnvironment() === "development"}
      claude={await readClaudeEntry(query, signedQuery, secret)}
    />
  )
}

export function AuthEntryFallback({ mode }: Pick<AuthEntryProps, "mode">) {
  return (
    <div role="status" className="grid gap-4" aria-label={mode === "sign-up" ? "Loading account creation form" : "Loading sign in form"}>
      {isClaudeSignInEnabled() ? <Skeleton className="h-28 rounded-[16px]" /> : null}
      {mode === "sign-up" ? <Skeleton className="h-20 rounded-[16px]" /> : null}
      <Skeleton className="h-20 rounded-[16px]" />
      <Skeleton className="h-12 rounded-[16px]" />
    </div>
  )
}

const descriptions: Record<ClaudeAuthPage, { otp: string; claude: string }> = {
  "sign-in": {
    otp: "We’ll email you a one-time code to open your team’s shared skill library.",
    claude: "Sign in with Claude or with a one-time email code to open your team’s shared skill library.",
  },
  "sign-up": {
    otp: "Enter your email for a one-time code, then start the free library your team can use across agent setups.",
    claude:
      "Sign up with Claude or enter your email for a one-time code, then start the free library your team can use across agent setups.",
  },
}

function currentDescription(mode: ClaudeAuthPage) {
  return descriptions[mode][isClaudeSignInEnabled() ? "claude" : "otp"]
}

async function RequestDescription({ mode }: Pick<AuthEntryProps, "mode">) {
  await connection()
  return currentDescription(mode)
}

/** The flag is a runtime variable, so the prerendered text is only the fallback. */
export function AuthDescription({ mode }: Pick<AuthEntryProps, "mode">) {
  return (
    <Suspense fallback={currentDescription(mode)}>
      <RequestDescription mode={mode} />
    </Suspense>
  )
}
