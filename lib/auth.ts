import { mcp } from "@better-auth/mcp"
import { betterAuth } from "better-auth"
import { APIError, isAPIError } from "better-auth/api"
import { emailOTP, jwt, organization } from "better-auth/plugins"
import { nextCookies } from "better-auth/next-js"

import {
  getAuthBaseUrl as resolveAuthBaseUrl,
  getDeploymentEnvironment,
  getMcpResource,
  getPreviewTestSignInOtp,
  getTrustedOrigins,
  isPreviewTestSignInEmail,
} from "@/lib/auth-environment"
import {
  claudeAuthPlugin,
  claudeDatabaseHooks,
  claudeProvider,
  isClaudeSignInEnabled,
  validateClaudeUser,
} from "@/lib/claude-auth/plugin"
import { authLogger } from "@/lib/auth-logger"
import { sendSignInOtp } from "@/lib/email/send-sign-in-otp"
import { sendTeamInvitation } from "@/lib/email/send-team-invitation"
import { pool } from "@/lib/db"
import { oauthScopes } from "@/lib/oauth-scopes"

const isDevelopment = getDeploymentEnvironment() === "development"

const otpExpiresInSeconds = 300

export const auth = betterAuth({
  database: pool,
  logger: authLogger,
  onAPIError: {
    onError(error, ctx) {
      if (isAPIError(error) && error.statusCode < 500) return
      ctx.logger.error("Auth request failed", error)
      // Better Call logs uncaught exceptions directly, outside the auth logger.
      if (!isAPIError(error)) throw new APIError("INTERNAL_SERVER_ERROR")
    },
  },
  secret: process.env.BETTER_AUTH_SECRET,
  baseURL: resolveAuthBaseUrl(),
  trustedOrigins: getTrustedOrigins(),
  session: { expiresIn: 60 * 60 * 24 * 7, updateAge: 60 * 60 * 24 },
  ...(isClaudeSignInEnabled() ? {
    account: { updateAccountOnSignIn: false },
    databaseHooks: claudeDatabaseHooks,
    user: { validateUserInfo: validateClaudeUser },
  } : {}),
  plugins: [
    claudeProvider,
    claudeAuthPlugin,
    emailOTP({
      otpLength: 6,
      expiresIn: otpExpiresInSeconds,
      allowedAttempts: 3,
      // Preview only: the reserved test identity signs in with the
      // Preview-scoped secret (see getPreviewTestSignInSecret). Returning
      // undefined keeps Better Auth's random OTP for everyone else.
      generateOTP: (data) => getPreviewTestSignInOtp(data),
      // In development, any 6-digit code verifies so local auth works without Resend.
      storeOTP: isDevelopment
        ? {
            hash: async (otp) => (/^\d{6}$/.test(otp) ? "dev-otp-bypass" : "dev-otp-reject"),
          }
        : "hashed",
      async sendVerificationOTP({ email, otp, type }) {
        if (type !== "sign-in") {
          console.warn("Ignoring unsupported OTP email type", { type })
          return
        }
        if (isDevelopment) {
          console.info("Skipping sign-in OTP email in development")
          return
        }
        // The test identity is undeliverable: never send it mail, anywhere.
        if (isPreviewTestSignInEmail(email)) {
          console.info("Skipping sign-in OTP email for the preview test identity")
          return
        }
        // Better Auth may background this call; still await delivery work so
        // serverless runtimes keep the promise alive when awaited upstream.
        try {
          await sendSignInOtp({ email, otp, expiresInSeconds: otpExpiresInSeconds })
        } catch (error) {
          console.error("Unable to send sign-in OTP email", {
            name: error instanceof Error ? error.name : "UnknownError",
          })
          throw error
        }
      },
    }),
    organization({
      cancelPendingInvitationsOnReInvite: true,
      async sendInvitationEmail(data) {
        // Never throw: invitation creation must succeed so callers can return
        // the invite URL even when Resend is down. UI send path surfaces failures.
        try {
          await sendTeamInvitation({
            invitationId: data.id,
            email: data.email,
            role: data.role,
            teamName: data.organization.name,
            inviterName: data.inviter.user.name,
            inviterEmail: data.inviter.user.email,
            expiresAt: data.invitation.expiresAt,
          })
        } catch (error) {
          console.error("Unable to send invitation email from auth hook", {
            name: error instanceof Error ? error.name : "UnknownError",
          })
        }
      },
    }),
    jwt(),
    // `mcp()` is the oauth-provider plugin configured for MCP: it seeds the
    // resource row, audience-binds issued tokens to it, and links it to newly
    // registered clients.
    mcp({
      loginPage: "/sign-in",
      consentPage: "/consent",
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      allowPublicClientPrelogin: true,
      scopes: [...oauthScopes],
      resource: getMcpResource(),
      // Clients registered on 1.6 have no `oauthClientResource` link and would
      // fail per-client resource checks. This server exposes exactly one
      // resource, so implicit access is equivalent to linking every client.
      enforcePerClientResources: false,
    }),
    nextCookies(),
  ],
  ...(isDevelopment
    ? {
        advanced: {
          defaultCookieAttributes: { sameSite: "none" as const, secure: true },
        },
      }
    : {}),
})

export function getAuthBaseUrl() {
  return resolveAuthBaseUrl() ?? "http://localhost:3000"
}
