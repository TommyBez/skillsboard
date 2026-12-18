import { logger } from "@better-auth/core/env"
import type { BetterAuthOptions, BetterAuthPlugin } from "better-auth"
import {
  addOAuthServerContext,
  APIError,
  createAuthEndpoint,
  createAuthMiddleware,
  getOAuthState,
} from "better-auth/api"
import { authorizationCodeRequest } from "better-auth/oauth2"
import { genericOAuth } from "better-auth/plugins/generic-oauth"
import { createRemoteJWKSet, decodeJwt } from "jose"
import { z } from "zod"

import {
  claudeAuthPage,
  CLAUDE_OTP_ATTEMPT_HEADER,
  CLAUDE_OTP_LINK_ERROR_HEADER,
  CLAUDE_PROVIDER_ERROR_FALLBACK,
  CLAUDE_PROVIDER_ID,
  takeFrameworkError,
} from "@/lib/claude-auth/contract"
import {
  claudeErrorDestination,
  CLAUDE_ENTRY_TTL,
  claudeOtpAttemptId,
  type ClaudeOtpAttemptId,
} from "@/lib/claude-auth/entry-result"
import {
  claudeAccountId,
  createClaudeOtpIntent,
  finalizeClaudeOtpIntent,
  findClaudeEmailMatch,
  findClaudeOwner,
  readClaudeOtpIntent,
} from "@/lib/claude-auth/ownership"
import {
  asciiEmail,
  claudeLinkDecision,
  getClaudeOAuthConfig,
  mapClaudeCallbackError,
} from "@/lib/claude-auth/policy"
import { captureClaudeFailure } from "@/lib/claude-auth/analytics"
import { readClaudeTokenResponse } from "@/lib/claude-auth/errors"
import { suppressClaudeAnalytics } from "@/lib/claude-auth/privacy"
import { claudeSuccessEvent } from "@/lib/claude-auth/outcome"
import { safeReturnTo } from "@/lib/safe-return-to"
import { capturePostHogEvent } from "@/lib/posthog-server"

type OAuthState = NonNullable<Awaited<ReturnType<typeof getOAuthState>>>
type Flow = {
  sub: string
  decision: ReturnType<typeof claudeLinkDecision>
  attemptedUserId?: string
  createdUserId?: string
}
const flowByState = new WeakMap<OAuthState, Flow>()
const oauthConfig = getClaudeOAuthConfig()

export function isClaudeSignInEnabled() {
  return oauthConfig !== null
}

const profileSchema = z.object({
  sub: z.string().min(1),
  email: z.string().optional().catch(undefined),
  email_verified: z.boolean().optional().catch(undefined),
  name: z.string().optional().catch(undefined),
  exp: z.number(),
  iat: z.number(),
})

const tokenEndpointAuth = { method: "client_secret_post" } as const
const providerRequestTimeoutMs = 3000

const genericClaude = genericOAuth({
  config: oauthConfig ? [{
    providerId: CLAUDE_PROVIDER_ID,
    clientId: oauthConfig.clientId,
    clientSecret: oauthConfig.clientSecret,
    authorizationUrl: oauthConfig.authorizationUrl,
    tokenUrl: oauthConfig.tokenUrl,
    scopes: ["openid", "email", "profile"],
    tokenEndpointAuth,
    disableProviderLogout: true,
    accountSubject: ({ profile }) => profile.id ?? "",
    async getToken(code) {
      // Keep Better Auth's request construction and token mapping. Bound the
      // HTTP request here because its default exchange has no timeout option.
      const { body, headers } = await authorizationCodeRequest({
        ...code,
        options: { clientId: oauthConfig.clientId, clientSecret: oauthConfig.clientSecret },
        tokenEndpoint: oauthConfig.tokenUrl,
        tokenEndpointAuth,
      })
      const response = await fetch(oauthConfig.tokenUrl, {
        method: "POST",
        body,
        headers,
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(providerRequestTimeoutMs),
      })
      if (!response.ok) throw new Error(`Claude token exchange returned HTTP ${response.status}`)
      return readClaudeTokenResponse(response)
    },
    async getUserInfo({ idToken }) {
      const state = await getOAuthState()
      if (state?.serverContext?.provider !== CLAUDE_PROVIDER_ID || state.link || !idToken) return null

      try {
        // genericOAuth verifies the ID token before calling getUserInfo.
        const { success, data: profile } = profileSchema.safeParse(decodeJwt(idToken))
        if (!success) return null

        const owner = await findClaudeOwner(profile.sub)
        const normalized = asciiEmail(profile.email)
        const email = normalized && z.email().safeParse(normalized).success ? normalized : null
        const localUser = !owner && email ? await findClaudeEmailMatch(email) : undefined
        const decision = claudeLinkDecision({
          ownerId: owner?.id,
          email,
          emailVerified: profile.email_verified === true,
          localUser,
        })
        flowByState.set(state, { sub: profile.sub, decision })
        if (decision.kind !== "owned" && decision.kind !== "auto_link" && decision.kind !== "new_user") {
          return null
        }

        const profileEmail = email ?? owner?.email
        if (!profileEmail) return null
        return {
          id: profile.sub,
          email: profileEmail,
          emailVerified: email !== null && profile.email_verified === true,
          name: profile.name || profileEmail.split("@")[0],
        }
      } catch (error) {
        logger.error("Unable to resolve the Claude profile", error)
        throw new Error("Unable to resolve the Claude profile")
      }
    },
  }] : [],
})

export const claudeProvider = {
  ...genericClaude,
  async init(ctx) {
    const result = await genericClaude.init(ctx)
    if (!oauthConfig) return result
    const provider = result.context.socialProviders.find(({ id }) => id === CLAUDE_PROVIDER_ID)
    if (!provider) throw new Error("Claude OIDC provider registration failed")

    // Better Auth 1.7.7 only sets these fields through discovery. Configure the
    // same provider instance held by genericOAuth so it uses its built-in verifier.
    provider.issuer = oauthConfig.issuer
    provider.idToken = {
      jwks: createRemoteJWKSet(new URL(oauthConfig.jwksUrl), { timeoutDuration: providerRequestTimeoutMs }),
      issuer: oauthConfig.issuer,
      audience: oauthConfig.clientId,
      algorithms: ["ES256"],
    }
    provider.requiresIdTokenNonce = true
    return result
  },
} satisfies BetterAuthPlugin

const discardedProviderTokens = {
  accessToken: null,
  refreshToken: null,
  idToken: null,
  accessTokenExpiresAt: null,
  refreshTokenExpiresAt: null,
}

export const claudeDatabaseHooks: BetterAuthOptions["databaseHooks"] = {
  user: {
    create: {
      async after(user) {
        const state = await getOAuthState()
        const flow = state && flowByState.get(state)
        if (flow?.decision.kind === "new_user") flow.createdUserId = user.id
      },
    },
  },
  account: {
    create: {
      async before(account) {
        if (account.providerId !== CLAUDE_PROVIDER_ID) return
        const state = await getOAuthState()
        const flow = state && flowByState.get(state)
        if (flow) flow.attemptedUserId = account.userId
        return {
          data: { ...account, ...discardedProviderTokens, id: claudeAccountId(account.accountId) },
        }
      },
    },
  },
}

export const validateClaudeUser: NonNullable<BetterAuthOptions["user"]>["validateUserInfo"] =
  async ({ user, source }) => {
    if (source.oauth?.providerId !== CLAUDE_PROVIDER_ID) return
    const state = await getOAuthState()
    const flow = state && flowByState.get(state)
    const decision = flow?.decision
    if (source.action === "create-user" && (decision?.kind !== "new_user" || user.emailVerified !== true)) {
      return { error: "provider_error" }
    }
    if (decision && "userId" in decision && decision.userId !== user.id) {
      return { error: "already_linked_other_user" }
    }
  }

type AuthHook = Parameters<typeof createAuthMiddleware>[0]
type HookContext = Parameters<AuthHook>[0]

function intentCookie(ctx: HookContext, attemptId: ClaudeOtpAttemptId) {
  return ctx.context.createAuthCookie(`claude_otp_intent.${attemptId}`, {
    maxAge: CLAUDE_ENTRY_TTL,
    httpOnly: true,
    sameSite: "lax",
  })
}

type HookMatcherContext = Parameters<NonNullable<NonNullable<BetterAuthPlugin["hooks"]>["before"]>[number]["matcher"]>[0]

function isClaudeEntry(ctx: HookMatcherContext) {
  return (ctx.path === "/sign-in/social" || ctx.path === "/link-social") &&
    ctx.body?.provider === CLAUDE_PROVIDER_ID
}

function isClaudeCallback(ctx: HookMatcherContext) {
  return ctx.path === "/callback/:id" && ctx.params?.id === CLAUDE_PROVIDER_ID &&
    ctx.method === "GET"
}

const INVALID_CALLBACK = "invalid_callback"

export const claudeAuthPlugin = {
  id: "claude-auth",
  endpoints: {
    readClaudeOtpPrefill: createAuthEndpoint.serverOnly({
      method: "GET",
      query: z.object({ attemptId: claudeOtpAttemptId }),
    }, async (ctx) => {
      if (!isClaudeSignInEnabled()) return null
      const { attemptId } = ctx.query
      const cookie = intentCookie(ctx, attemptId)
      if (await ctx.getSignedCookie(cookie.name, ctx.context.secret) !== attemptId) return null
      return (await readClaudeOtpIntent(attemptId))?.email ?? null
    }),
  },
  hooks: oauthConfig ? {
    before: [{
      matcher: isClaudeEntry,
      handler: createAuthMiddleware(async (ctx) => {
        if (ctx.path === "/link-social") {
          throw new APIError("NOT_FOUND", { code: "PROVIDER_NOT_FOUND" })
        }
        if (ctx.body.idToken) throw new APIError("BAD_REQUEST", { code: "CLAUDE_CODE_FLOW_REQUIRED" })
        await addOAuthServerContext({
          provider: CLAUDE_PROVIDER_ID,
          claudeAnalyticsOptOut: suppressClaudeAnalytics(ctx.headers),
        })
        return {
          context: {
            body: {
              ...ctx.body,
              scopes: [],
              errorCallbackURL: ctx.body.errorCallbackURL || CLAUDE_PROVIDER_ERROR_FALLBACK,
            },
          },
        }
      }),
    }, {
      matcher: isClaudeCallback,
      handler: createAuthMiddleware(async (ctx) => {
        const issuer = ctx.context.socialProviders.find(({ id }) => id === CLAUDE_PROVIDER_ID)?.issuer
        const error = !ctx.query?.iss || (ctx.query.error && issuer && ctx.query.iss !== issuer)
          ? INVALID_CALLBACK
          : ctx.query.error === "access_denied" ? "access_denied" : ctx.query.error ? "provider_error" : undefined
        // Better Auth still parses and consumes state before redirecting on the error.
        if (error) return { context: { query: { ...ctx.query, error, error_description: "" } } }
      }),
    }],
    after: [{
      matcher: isClaudeCallback,
      handler: createAuthMiddleware(async (ctx) => {
        const { baseURL, newSession, responseHeaders } = ctx.context
        const state = await getOAuthState()
        const claudeState = state?.serverContext?.provider === CLAUDE_PROVIDER_ID ? state : null
        const flow = claudeState && flowByState.get(claudeState)
        const location = responseHeaders?.get("location")
        const page = claudeAuthPage(claudeState?.errorURL, baseURL)
        const analyticsOptOut = !claudeState ||
          suppressClaudeAnalytics(ctx.headers, claudeState.serverContext?.claudeAnalyticsOptOut)
        if (claudeState && newSession) {
          if (!flow) return
          flowByState.delete(claudeState)
          if (analyticsOptOut) return
          const startingPage = claudeState.errorURL ? new URL(claudeState.errorURL, baseURL) : null
          const destination = new URL(claudeState.newUserURL ?? claudeState.callbackURL, baseURL)
          const returnTo = safeReturnTo(startingPage?.searchParams.get("returnTo") ?? destination.pathname)
          capturePostHogEvent(claudeSuccessEvent({
            sessionUserId: newSession.user.id,
            createdUserId: flow.createdUserId,
            page,
            returnTo,
          }))
          if (flow.decision.kind === "auto_link" && flow.attemptedUserId) {
            capturePostHogEvent({
              event: "claude_account_linked",
              distinctId: flow.attemptedUserId,
              properties: { link_type: "auto_verified_email" },
            })
          }
          return
        }

        const framework = location ? takeFrameworkError(location, baseURL) : null
        const frameworkCode = framework?.code ?? null
        const recoveredStateError = !state && mapClaudeCallbackError(frameworkCode) === INVALID_CALLBACK
        let reason = claudeState || (!state && frameworkCode === "internal_server_error")
          ? mapClaudeCallbackError(frameworkCode)
          : INVALID_CALLBACK
        const decision = flow?.decision
        let attemptId: ClaudeOtpAttemptId | undefined
        try {
          const winner = flow?.attemptedUserId ? await findClaudeOwner(flow.sub) : undefined
          if (winner && winner.id !== flow?.attemptedUserId) {
            reason = "already_linked_other_user"
          } else if (flow && decision?.kind === "otp_required") {
            const id = await createClaudeOtpIntent({
              sub: flow.sub, email: decision.email, userId: decision.userId, page, analyticsOptOut,
            })
            const cookie = intentCookie(ctx, id)
            await ctx.setSignedCookie(cookie.name, id, ctx.context.secret, cookie.attributes)
            attemptId = id
          } else if (reason === "account_not_linked") {
            reason = "provider_error"
          }
        } catch (error) {
          ctx.context.logger.error("Unable to complete Claude callback", error)
          reason = "provider_error"
        }
        const result = attemptId
          ? { error: "account_not_linked" as const, attemptId }
          : { error: reason === "account_not_linked" ? "provider_error" as const : reason }
        const fallback = result.error === "provider_error" ? CLAUDE_PROVIDER_ERROR_FALLBACK : `${baseURL}/error`
        const destination = (claudeState?.errorURL ?? (recoveredStateError ? framework?.page : null)) ?? fallback
        const safeDestination = ctx.context.isTrustedOrigin(destination, { allowRelativePaths: true })
          ? destination
          : fallback
        if (!analyticsOptOut) {
          captureClaudeFailure(result.error, page ?? claudeAuthPage(safeDestination, baseURL), ctx.getCookie)
        }
        throw ctx.redirect(await claudeErrorDestination(safeDestination, baseURL, result, ctx.context.secret))
      }),
    }, {
      matcher: (ctx) => ctx.path === "/sign-in/email-otp" && !!ctx.context.newSession,
      handler: createAuthMiddleware(async (ctx) => {
        const otpUser = ctx.context.newSession?.user
        if (!otpUser) return
        const attempt = claudeOtpAttemptId.safeParse(ctx.headers?.get(CLAUDE_OTP_ATTEMPT_HEADER))
        if (!attempt.success) return
        const attemptId = attempt.data
        const cookie = intentCookie(ctx, attemptId)
        if (await ctx.getSignedCookie(cookie.name, ctx.context.secret) !== attemptId) {
          ctx.setHeader(CLAUDE_OTP_LINK_ERROR_HEADER, "intent_unavailable")
          return
        }

        try {
          const result = await finalizeClaudeOtpIntent(attemptId, otpUser)
          ctx.setCookie(cookie.name, "", { ...cookie.attributes, maxAge: 0 })
          if (result?.status === "linked" && !suppressClaudeAnalytics(ctx.headers, result.analyticsOptOut)) {
            capturePostHogEvent({
              event: "claude_account_linked",
              distinctId: otpUser.id,
              properties: { link_type: "after_otp" },
            })
          } else if (result?.status === "conflict") {
            ctx.setHeader(CLAUDE_OTP_LINK_ERROR_HEADER, "already_linked_other_user")
            if (!suppressClaudeAnalytics(ctx.headers, result.analyticsOptOut)) {
              captureClaudeFailure("already_linked_other_user", result.page, ctx.getCookie)
            }
          } else if (result?.status === "unavailable") {
            ctx.setHeader(CLAUDE_OTP_LINK_ERROR_HEADER, "intent_unavailable")
          }
        } catch (error) {
          ctx.setHeader(CLAUDE_OTP_LINK_ERROR_HEADER, "provider_error")
          ctx.context.logger.error("Unable to finalize Claude account after OTP", error)
        }
      }),
    }],
  } : undefined,
} satisfies BetterAuthPlugin
