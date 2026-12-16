import { Suspense } from "react"
import type { Metadata } from "next"

import { AccessShell } from "@/components/access-shell"
import { AuthDescription, AuthEntry, AuthEntryFallback } from "@/components/auth-entry"
import { isClaudeSignInEnabled } from "@/lib/claude-auth/server"

export const metadata: Metadata = {
  title: "Sign in",
  description: isClaudeSignInEnabled()
    ? "Sign in with Claude or with a one-time email code to open your team's shared skill library."
    : "Sign in with a one-time email code to open your team's skills library.",
  robots: {
    index: false,
    follow: false,
  },
}

interface SignInPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}

export default function SignInPage({ searchParams }: SignInPageProps) {
  return (
    <AccessShell
      marker="Sign in"
      title="Welcome back"
      description={<AuthDescription mode="sign-in" />}
      editorialTitle="Your team’s AI skills, ready when you need them."
      editorialBody="Find a skill a colleague has already added, then choose the source, install command, or ZIP that suits your setup."
    >
      <Suspense fallback={<AuthEntryFallback mode="sign-in" />}>
        <AuthEntry mode="sign-in" searchParams={searchParams} />
      </Suspense>
    </AccessShell>
  )
}
