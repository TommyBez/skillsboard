import type { ClaudeAuthError } from "@/lib/claude-auth/contract"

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
