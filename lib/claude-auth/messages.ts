import { isClaudeOtpLinkError, type ClaudeAuthError, type ClaudeOtpLinkError } from "@/lib/claude-auth/contract"

const notSignedIn = "We couldn’t sign you in with Claude. Try again, or use your email instead."

export const claudeAuthErrorMessages: Record<ClaudeAuthError, string> = {
  // Anthropic also sends this when the person cannot approve, so never say they declined.
  access_denied: "Claude sign-in didn’t complete. Try again, or use your email instead.",
  provider_error: notSignedIn,
  invalid_callback: notSignedIn,
  account_not_linked:
    "To connect Claude to your existing account, sign in once with the code we email you.",
  already_linked_other_user: "This Claude account is already connected to another Skills Board account.",
}

/** The email code worked and the person is signed in; only connecting Claude failed. */
const claudeOtpLinkErrorMessages: Record<ClaudeOtpLinkError, string> = {
  provider_error: "We couldn’t connect your Claude account. You can try again the next time you sign in.",
  already_linked_other_user: claudeAuthErrorMessages.already_linked_other_user,
  intent_unavailable: "Your Claude link expired. Sign in with Claude again to connect it.",
}

export function claudeOtpLinkErrorMessage(code: string | null): string | null {
  return isClaudeOtpLinkError(code) ? claudeOtpLinkErrorMessages[code] : null
}
