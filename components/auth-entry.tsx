import Link from "next/link"
import { redirect } from "next/navigation"
import { connection } from "next/server"
import { Suspense } from "react"

import { AuthForm, type ClaudeEntry } from "@/components/auth-form"
import { PrivateEmail } from "@/components/private-email"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { getDeploymentEnvironment } from "@/lib/auth-environment"
import { isClaudeAuthError, type ClaudeAuthPage } from "@/lib/claude-auth/contract"
import { isClaudeSignInEnabled, readClaudeOtpPrefill } from "@/lib/claude-auth/server"
import { getClaudeErrorParam, getOAuthAuthorizeContinuePath, getOAuthQueryString } from "@/lib/oauth-continue"
import { isInvitationPath, safeReturnTo } from "@/lib/safe-return-to"
import { getSession } from "@/lib/session"

interface AuthEntryProps {
  mode: ClaudeAuthPage
  searchParams: Promise<Record<string, string | string[] | undefined>>
}

async function readClaudeEntry(error: unknown): Promise<ClaudeEntry | null> {
  if (!isClaudeSignInEnabled()) return null
  const claudeError = isClaudeAuthError(error) ? error : null
  return { error: claudeError, prefillEmail: claudeError === "account_not_linked" ? await readPrefillEmail() : null }
}

/** Only saves typing, so a failed read must not take the form down with it. */
async function readPrefillEmail() {
  try {
    return (await readClaudeOtpPrefill())?.email ?? null
  } catch {
    console.error("Unable to read the Claude email prefill")
    return null
  }
}

export async function AuthEntry({ mode, searchParams }: AuthEntryProps) {
  const [session, params] = await Promise.all([getSession(), searchParams])
  const oauthContinue = getOAuthAuthorizeContinuePath(params)
  const oauthQuery = getOAuthQueryString(params)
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
      preserveQuery={oauthQuery}
      acceptAnyOtp={getDeploymentEnvironment() === "development"}
      claude={await readClaudeEntry(getClaudeErrorParam(params))}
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
