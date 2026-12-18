"use client"

import { useEffect, useState, useSyncExternalStore, type FormEvent } from "react"
import Link from "next/link"
import { REGEXP_ONLY_DIGITS } from "input-otp"
import { ArrowRightIcon, Loader2Icon } from "lucide-react"
import { authEntryClient } from "@/lib/auth-client"
import { captureAnalyticsEvent } from "@/lib/analytics-client"
import { syncPostHogIdentity } from "@/lib/posthog-client"
import {
  CLAUDE_CLIENT_ANALYTICS_EVENT,
  CLAUDE_OTP_ATTEMPT_HEADER,
  CLAUDE_OTP_LINK_ERROR_HEADER,
  CLAUDE_PROVIDER_ID,
  type ClaudeAuthError,
} from "@/lib/claude-auth/contract"
import type { ClaudeOtpAttemptId } from "@/lib/claude-auth/entry-result"
import { claudeAuthErrorMessages, claudeOtpLinkErrorMessage } from "@/lib/claude-auth/messages"
import { ClaudeSignInButton } from "@/components/claude-sign-in-button"
import { TermsNotice } from "@/components/terms-notice"
import { ButtonPendingContent } from "@/components/button-pending-content"
import { PrivateEmail } from "@/components/private-email"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldGroup, FieldLabel, FieldSeparator } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@/components/ui/input-otp"
import { cn } from "@/lib/utils"
import { destinationAfterOtp } from "@/lib/destination-after-otp"

interface AuthFormProps {
  mode: "sign-in" | "sign-up"
  returnTo?: string
  /** Resume OAuth/MCP authorize after login (full-page navigation). */
  continueHref?: string | null
  /** OAuth query verified by the server before rendering the form. */
  oauthQuery?: string | null
  /** Development-only: any 6-digit code is accepted and no email is sent. */
  acceptAnyOtp?: boolean
  /** Present only when the server has Claude sign-in enabled. */
  claude?: ClaudeEntry | null
}

export type ClaudeEntry =
  | { error: Exclude<ClaudeAuthError, "account_not_linked"> | null }
  | {
      error: "account_not_linked"
      prefillEmail: string | null
      attemptId: ClaudeOtpAttemptId
      parameter: readonly [name: string, token: string]
    }

const RESEND_COOLDOWN_SECONDS = 60
const OTP_LENGTH = 6
const OTP_SLOTS = Array.from({ length: OTP_LENGTH }, (_, slot) => slot)

const otpSlotClassName =
  "size-11 rounded-[14px] border border-border bg-background text-base first:rounded-[14px] first:border-l last:rounded-[14px] data-[active=true]:border-primary data-[active=true]:ring-primary/30 sm:size-12"

const NEW_USER_WINDOW_MS = 2 * 60 * 1000

function emailLocalPart(value: string): string {
  const local = value.split("@")[0]?.trim()
  return local || value
}

/** Sign-in and sign-up share `signIn.emailOtp`; this is only for which event to emit. */
function isNewlyCreatedUser(user: { createdAt?: unknown } | null | undefined): boolean {
  if (!user?.createdAt) return false
  const createdAtMs = new Date(user.createdAt as string | Date).getTime()
  if (Number.isNaN(createdAtMs)) return false
  return Date.now() - createdAtMs < NEW_USER_WINDOW_MS
}

const subscribeToNothing = () => () => {}

/** False in the server's HTML, where a submit would be the browser's own. */
function useInteractive() {
  return useSyncExternalStore(subscribeToNothing, () => true, () => false)
}

function authPageHref(mode: AuthFormProps["mode"], query: URLSearchParams) {
  return query.size ? `/${mode}?${query}` : `/${mode}`
}

export function AuthForm({
  mode,
  returnTo = "/library",
  continueHref = null,
  oauthQuery = null,
  acceptAnyOtp = false,
  claude = null,
}: AuthFormProps) {
  const [step, setStep] = useState<"email" | "otp" | "signed-in">("email")
  const [email, setEmail] = useState(claude?.error === "account_not_linked" ? claude.prefillEmail ?? "" : "")
  const [claudeAttempt] = useState(claude?.error === "account_not_linked" ? claude.attemptId : undefined)
  const [name, setName] = useState("")
  const [otp, setOtp] = useState("")
  const [error, setError] = useState(claude?.error ? claudeAuthErrorMessages[claude.error] : "")
  const [pendingAction, setPendingAction] = useState<"claude" | "email" | "verify" | "resend" | null>(null)
  const [resendIn, setResendIn] = useState(0)
  const [signedInDestination, setSignedInDestination] = useState("")
  const isInteractive = useInteractive()
  const isPending = pendingAction !== null
  const isSignUp = mode === "sign-up"
  const signupContext = returnTo.startsWith("/invite/") ? "team_invitation" : "new_team"
  const destination = continueHref ?? destinationAfterOtp(returnTo, mode)
  const oauthBody = oauthQuery ? { oauth_query: oauthQuery } : {}
  const pageQuery = new URLSearchParams(oauthQuery ?? undefined)
  if (returnTo !== "/library" && !pageQuery.has("returnTo")) pageQuery.set("returnTo", returnTo)
  const errorCallbackURL = authPageHref(mode, pageQuery)
  if (claude?.error === "account_not_linked") pageQuery.set(...claude.parameter)
  const alternateHref = authPageHref(isSignUp ? "sign-in" : "sign-up", pageQuery)

  useEffect(() => {
    if (resendIn <= 0) return
    const timer = window.setTimeout(() => setResendIn((seconds) => seconds - 1), 1000)
    return () => window.clearTimeout(timer)
  }, [resendIn])

  useEffect(() => {
    // Back from Claude can restore this page as it was left: waiting.
    function handlePageShow(event: PageTransitionEvent) {
      if (event.persisted) setPendingAction(null)
    }
    window.addEventListener("pageshow", handlePageShow)
    return () => window.removeEventListener("pageshow", handlePageShow)
  }, [])

  async function handleClaudeSignIn() {
    if (isPending) return
    setPendingAction("claude")
    setError("")
    // On both pages: Claude creates the account whichever one the person started from.
    captureAnalyticsEvent(
      CLAUDE_CLIENT_ANALYTICS_EVENT,
      { method: "claude", signup_context: signupContext, page: mode },
      { send_instantly: true },
    )

    const result = await authEntryClient.signIn
      .social({
        ...oauthBody,
        provider: CLAUDE_PROVIDER_ID,
        callbackURL: destination,
        errorCallbackURL,
      })
      .catch(() => null)
    if (result?.data?.url) {
      window.location.assign(result.data.url)
      return
    }

    // Without an error the server redirected to errorCallbackURL, and reported why.
    if (!result || result.error) {
      captureAnalyticsEvent("claude_sign_in_failed", {
        page: mode,
        reason: "provider_error",
        $process_person_profile: false,
      })
    }
    setError(claudeAuthErrorMessages.provider_error)
    setPendingAction(null)
  }

  async function sendOtp(nextEmail: string) {
    const result = await authEntryClient.emailOtp.sendVerificationOtp({
      ...oauthBody,
      email: nextEmail,
      type: "sign-in",
    })
    if (result.error) {
      throw new Error(
        result.error.message ??
          (acceptAnyOtp
            ? "We couldn’t start sign-in. Try again."
            : "We couldn’t send a sign-in code. Try again."),
      )
    }
    setResendIn(RESEND_COOLDOWN_SECONDS)
  }

  async function handleEmailSubmit(formData: FormData) {
    setPendingAction("email")
    setError("")
    const nextEmail = String(formData.get("email")).trim().toLowerCase()
    const nextName = isSignUp ? String(formData.get("name")).trim() : name

    if (isSignUp) {
      captureAnalyticsEvent("signup_form_submitted", {
        method: "email_otp",
        signup_context: signupContext,
      })
    }

    try {
      await sendOtp(nextEmail)
      setEmail(nextEmail)
      if (isSignUp) setName(nextName)
      setOtp("")
      setStep("otp")
    } catch (sendError) {
      setError(
        sendError instanceof Error
          ? sendError.message
          : acceptAnyOtp
            ? "We couldn’t start sign-in. Try again."
            : "We couldn’t send a sign-in code. Try again.",
      )
    } finally {
      setPendingAction(null)
    }
  }

  function handleEmailFormSubmit(event: FormEvent<HTMLFormElement>) {
    // Avoid React 19 form actions so pending useState updates paint immediately.
    event.preventDefault()
    void handleEmailSubmit(new FormData(event.currentTarget))
  }

  async function verifyOtp(nextOtp: string) {
    setPendingAction("verify")
    setError("")

    try {
      const displayName = name.trim() || emailLocalPart(email)
      let claudeLinkError: string | null = null
      const result = await authEntryClient.signIn.emailOtp(
        { ...oauthBody, email, otp: nextOtp, name: displayName },
        {
          headers: claudeAttempt ? { [CLAUDE_OTP_ATTEMPT_HEADER]: claudeAttempt } : undefined,
          onResponse({ response }) {
            claudeLinkError = response.headers.get(CLAUDE_OTP_LINK_ERROR_HEADER)
          },
        },
      )
      if (result.error) {
        setError(result.error.message ?? "That code didn’t work. Request a new one and try again.")
        return
      }
      const user =
        result.data && "user" in result.data && result.data.user && typeof result.data.user === "object"
          ? result.data.user
          : null
      const userId = user && "id" in user ? String(user.id) : null
      if (userId) {
        await syncPostHogIdentity({ userId })
      }
      // Both pages share signIn.emailOtp; emit based on whether the account was just created.
      if (isNewlyCreatedUser(user)) {
        captureAnalyticsEvent(
          "user_signed_up",
          { method: "email_otp", signup_context: signupContext },
          { send_instantly: true },
        )
      } else {
        captureAnalyticsEvent(
          "user_signed_in",
          { method: "email_otp" },
          { send_instantly: true },
        )
      }

      // For an MCP request the server has already resumed it and answers with the next page.
      const nextUrl =
        result.data && "url" in result.data && typeof result.data.url === "string" ? result.data.url : destination
      const linkErrorMessage = claudeOtpLinkErrorMessage(claudeLinkError)
      if (linkErrorMessage) {
        setError(linkErrorMessage)
        setSignedInDestination(nextUrl)
        setStep("signed-in")
        return
      }
      window.location.assign(nextUrl)
    } catch {
      setError("That code didn’t work. Request a new one and try again.")
    } finally {
      setPendingAction(null)
    }
  }

  async function handleOtpSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (otp.length !== OTP_LENGTH || isPending) return
    await verifyOtp(otp)
  }

  async function handleResend() {
    if (resendIn > 0 || isPending) return
    setPendingAction("resend")
    setError("")
    try {
      await sendOtp(email)
      setOtp("")
    } catch (sendError) {
      setError(
        sendError instanceof Error
          ? sendError.message
          : acceptAnyOtp
            ? "We couldn’t start sign-in. Try again."
            : "We couldn’t send a sign-in code. Try again.",
      )
    } finally {
      setPendingAction(null)
    }
  }

  const errorAlert = error ? (
    <p className="rounded-[16px] border border-destructive/25 bg-destructive/5 px-4 py-3 text-sm text-destructive" role="alert">
      {error}
    </p>
  ) : null

  if (step === "signed-in") {
    return (
      <div className="flex flex-col gap-5">
        {errorAlert}
        <p className="text-sm leading-relaxed text-muted-foreground">
          You’re signed in as <PrivateEmail className="font-medium text-foreground">{email}</PrivateEmail>.
        </p>
        <Button
          size="lg"
          className="h-12 w-full rounded-[16px] px-6"
          autoFocus
          onClick={() => window.location.assign(signedInDestination)}
        >
          Continue
          <ArrowRightIcon data-icon="inline-end" />
        </Button>
      </div>
    )
  }

  if (step === "otp") {
    return (
      <form onSubmit={handleOtpSubmit} className="flex flex-col gap-5">
        <FieldGroup className="gap-4">
          <Field>
            <FieldLabel
              htmlFor="otp"
              className="font-mono text-[0.68rem] font-semibold uppercase tracking-[0.16em] text-muted-foreground"
            >
              One-time code
            </FieldLabel>
            <InputOTP
              id="otp"
              name="otp"
              maxLength={OTP_LENGTH}
              pattern={REGEXP_ONLY_DIGITS}
              inputMode="numeric"
              value={otp}
              onChange={setOtp}
              disabled={isPending}
              autoFocus
              containerClassName="w-full justify-between gap-1.5 sm:gap-2"
            >
              <InputOTPGroup className="w-full justify-between gap-1.5 sm:gap-2">
                {OTP_SLOTS.map((slot) => (
                  <InputOTPSlot key={slot} index={slot} className={otpSlotClassName} />
                ))}
              </InputOTPGroup>
            </InputOTP>
            <FieldDescription className="text-xs">
              {acceptAnyOtp ? (
                <>
                  Development mode: enter any {OTP_LENGTH}-digit code for{" "}
                  <PrivateEmail className="font-medium text-foreground">{email}</PrivateEmail>. No email is sent.
                </>
              ) : (
                <>
                  Enter the {OTP_LENGTH}-digit code we sent to{" "}
                  <PrivateEmail className="font-medium text-foreground">{email}</PrivateEmail>.
                </>
              )}
            </FieldDescription>
          </Field>
        </FieldGroup>
        {errorAlert}
        {isSignUp ? <TermsNotice action="creating your account" /> : null}
        <Button
          type="submit"
          size="lg"
          className="h-12 w-full rounded-[16px] px-6"
          disabled={isPending || otp.length !== OTP_LENGTH}
          aria-busy={pendingAction === "verify" || undefined}
        >
          <ButtonPendingContent pending={pendingAction === "verify"} pendingLabel="Verifying…">
            {isSignUp ? "Verify and create account" : "Verify and sign in"}
            <ArrowRightIcon data-icon="inline-end" />
          </ButtonPendingContent>
        </Button>
        <div className="flex flex-col gap-2 border-t border-border pt-4 text-center text-sm text-muted-foreground">
          {!acceptAnyOtp ? (
            <button
              type="button"
              className="inline-flex items-center justify-center gap-1.5 font-medium text-foreground underline decoration-primary/50 underline-offset-4 transition-colors hover:text-primary disabled:cursor-not-allowed disabled:no-underline disabled:opacity-50"
              onClick={handleResend}
              disabled={isPending || resendIn > 0}
              aria-busy={pendingAction === "resend" || undefined}
            >
              {pendingAction === "resend" ? (
                <>
                  <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
                  Sending…
                </>
              ) : resendIn > 0 ? (
                `Resend code in ${resendIn}s`
              ) : (
                "Resend code"
              )}
            </button>
          ) : null}
          <button
            type="button"
            className="font-medium text-foreground underline decoration-primary/50 underline-offset-4 transition-colors hover:text-primary"
            onClick={() => {
              setStep("email")
              setOtp("")
              setError("")
            }}
          >
            Use a different email
          </button>
        </div>
      </form>
    )
  }

  // With Claude above it, the email path still has to fit a short laptop screen.
  const inputClassName = cn(
    "h-12 rounded-[16px] border-border bg-background px-4 text-base shadow-none focus-visible:border-primary",
    claude && "short:h-10",
  )

  return (
    // `post` keeps the email out of the URL if the browser ever submits this itself.
    <form
      method="post"
      data-testid={`${mode}-content`}
      onSubmit={handleEmailFormSubmit}
      className={cn("flex flex-col gap-5", claude && "short:gap-3")}
    >
      {claude ? (
        <>
          <div className="flex flex-col gap-3 short:gap-2">
            <ClaudeSignInButton
              mode={mode}
              pending={pendingAction === "claude"}
              disabled={!isInteractive || isPending}
              onClick={handleClaudeSignIn}
            />
            <TermsNotice action="continuing with Claude" />
          </div>
          <FieldSeparator className="*:data-[slot=field-separator-content]:bg-card">or</FieldSeparator>
        </>
      ) : null}
      <FieldGroup className={cn("gap-4", claude && "short:gap-3")}>
        {isSignUp ? (
          <Field>
            <FieldLabel
              htmlFor="name"
              className="font-mono text-[0.68rem] font-semibold uppercase tracking-[0.16em] text-muted-foreground"
            >
              Your name
            </FieldLabel>
            <Input
              id="name"
              name="name"
              autoComplete="name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              className={inputClassName}
              required
            />
          </Field>
        ) : null}
        <Field>
          <FieldLabel
            htmlFor="email"
            className="font-mono text-[0.68rem] font-semibold uppercase tracking-[0.16em] text-muted-foreground"
          >
            Email
          </FieldLabel>
          <Input
            id="email"
            name="email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            className={inputClassName}
            required
          />
          <FieldDescription className="text-xs">
            {acceptAnyOtp
              ? "Development mode: continue with any 6-digit code. No email is sent."
              : "We’ll email you a one-time code. No password needed."}
          </FieldDescription>
        </Field>
      </FieldGroup>
      {errorAlert}
      <TermsNotice action="continuing" />
      <Button
        type="submit"
        size="lg"
        className="h-12 w-full rounded-[16px] px-6"
        disabled={!isInteractive || isPending}
        aria-busy={pendingAction === "email" || undefined}
      >
        <ButtonPendingContent pending={pendingAction === "email"} pendingLabel="Starting…">
          {acceptAnyOtp ? "Continue" : "Email me a code"}
          <ArrowRightIcon data-icon="inline-end" />
        </ButtonPendingContent>
      </Button>
      <p className="border-t border-border pt-4 text-center text-sm text-muted-foreground">
        {isSignUp ? "Already have an account?" : "New to Skills Board?"}{" "}
        <Link
          className="font-medium text-foreground underline decoration-primary/50 underline-offset-4 transition-colors hover:text-primary"
          href={alternateHref}
        >
          {isSignUp ? "Sign in" : "Create an account"}
        </Link>
      </p>
    </form>
  )
}
