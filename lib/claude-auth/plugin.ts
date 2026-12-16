import { randomUUID } from "node:crypto"
import type { BetterAuthOptions, BetterAuthPlugin } from "better-auth"
import {
  addOAuthServerContext,
  APIError,
  createAuthEndpoint,
  createAuthMiddleware,
  getOAuthState,
} from "better-auth/api"
import { genericOAuth } from "better-auth/plugins/generic-oauth"
import { createRemoteJWKSet, decodeJwt } from "jose"
import { z } from "zod"

import {
  CLAUDE_ERROR_PARAM,
  claudeErrorDestination,
  CLAUDE_OTP_LINK_ERROR_HEADER,
  CLAUDE_PROVIDER_ID,
  type ClaudeAuthError,
  type ClaudeAuthPage,
  type ClaudeOtpPrefill,
} from "@/lib/claude-auth/contract"
import {
  claudeAccountId,
  CLAUDE_INTENT_COOKIE,
  CLAUDE_INTENT_TTL,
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
import { capturePostHogEvent } from "@/lib/posthog-server"

type OAuthState = NonNullable<Awaited<ReturnType<typeof getOAuthState>>>
type Flow = {
  sub: string
  decision: ReturnType<typeof claudeLinkDecision>
  attemptedUserId?: string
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

const genericClaude = genericOAuth({
  config: oauthConfig ? [{
    providerId: CLAUDE_PROVIDER_ID,
    clientId: oauthConfig.clientId,
    clientSecret: oauthConfig.clientSecret,
    authorizationUrl: oauthConfig.authorizationUrl,
    tokenUrl: oauthConfig.tokenUrl,
    scopes: ["openid", "email", "profile"],
    tokenEndpointAuth: { method: "client_secret_post" },
    disableProviderLogout: true,
    accountSubject: ({ profile }) => profile.id ?? "",
    async getUserInfo({ idToken }) {
      const state = await getOAuthState()
      if (state?.serverContext?.provider !== CLAUDE_PROVIDER_ID || !idToken) return null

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
          selectedUserId: state.link?.userId,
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
      } catch {
        console.error("Unable to resolve the Claude profile")
        return null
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
      jwks: createRemoteJWKSet(new URL(oauthConfig.jwksUrl), { timeoutDuration: 3000 }),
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
    update: {
      async before(account) {
        if (account.providerId !== CLAUDE_PROVIDER_ID) return
        return { data: { ...account, ...discardedProviderTokens } }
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

function authPage(url: string | undefined, baseURL: string): ClaudeAuthPage | undefined {
  if (!url) return
  const path = new URL(url, baseURL).pathname
  if (path === "/sign-in") return "sign-in"
  if (path === "/sign-up") return "sign-up"
}

function captureFailure(reason: ClaudeAuthError, page: ClaudeAuthPage | undefined) {
  if (!page) return
  capturePostHogEvent({
    event: "claude_sign_in_failed",
    distinctId: randomUUID(),
    properties: { page, reason, $process_person_profile: false },
  })
}

type AuthHook = Parameters<typeof createAuthMiddleware>[0]
type HookContext = Parameters<AuthHook>[0]

function intentCookie(ctx: HookContext) {
  return ctx.context.createAuthCookie(CLAUDE_INTENT_COOKIE, {
    maxAge: CLAUDE_INTENT_TTL,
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
    readClaudeOtpPrefill: createAuthEndpoint.serverOnly({ method: "GET" },
      async (ctx): Promise<ClaudeOtpPrefill | null> => {
        if (!isClaudeSignInEnabled()) return null
        const id = await ctx.getSignedCookie(intentCookie(ctx).name, ctx.context.secret)
        if (!id) return null
        const intent = await readClaudeOtpIntent(id)
        return intent ? { email: intent.email } : null
      },
    ),
  },
  hooks: oauthConfig ? {
    before: [{
      matcher: isClaudeEntry,
      handler: createAuthMiddleware(async (ctx) => {
        if (ctx.body.idToken) throw new APIError("BAD_REQUEST", { code: "CLAUDE_CODE_FLOW_REQUIRED" })
        await addOAuthServerContext({ provider: CLAUDE_PROVIDER_ID })
        return { context: { body: { ...ctx.body, scopes: [] } } }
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

        const createAccount = ctx.context.internalAdapter.createAccount
        const createClaudeAccount: typeof createAccount = async (account) => {
          try {
            return await createAccount(account)
          } catch (error) {
            const state = await getOAuthState()
            if (account.providerId !== CLAUDE_PROVIDER_ID || !state?.link ||
                state.serverContext?.provider !== CLAUDE_PROVIDER_ID) throw error

            const reason = error && typeof error === "object" &&
              "code" in error && error.code === "23505" &&
              "constraint" in error && error.constraint === "account_pkey"
              ? "already_linked_other_user"
              : "provider_error"
            const { baseURL } = ctx.context
            throw ctx.redirect(claudeErrorDestination(state.errorURL ?? `${baseURL}/error`, baseURL, reason))
          }
        }
        // Explicit linking lets write failures escape the core callback.
        return { context: { context: { internalAdapter: { createAccount: createClaudeAccount } } } }
      }),
    }],
    after: [{
      matcher: isClaudeCallback,
      handler: createAuthMiddleware(async (ctx) => {
        const { baseURL, newSession, responseHeaders } = ctx.context
        const state = await getOAuthState()
        const isClaudeState = state?.serverContext?.provider === CLAUDE_PROVIDER_ID
        const flow = isClaudeState && state ? flowByState.get(state) : undefined
        const location = responseHeaders?.get("location")
        const page = authPage(isClaudeState ? state?.errorURL : undefined, baseURL)
        const successfulLink = state?.link && state.callbackURL === location
        if (isClaudeState && (newSession || successfulLink)) {
          if (flow?.decision.kind === "auto_link" && flow.attemptedUserId) {
            capturePostHogEvent({
              event: "claude_account_linked",
              distinctId: flow.attemptedUserId,
              properties: { link_type: "auto_verified_email" },
            })
          }
          return
        }

        const frameworkCode = location
          ? new URL(location, baseURL).searchParams.getAll(CLAUDE_ERROR_PARAM).at(-1) ?? null
          : null
        const recoveredStateError = !state && mapClaudeCallbackError(frameworkCode) === INVALID_CALLBACK
        const destination = (isClaudeState ? state?.errorURL : recoveredStateError ? location : null) ??
          `${baseURL}/error`
        const safeDestination = ctx.context.isTrustedOrigin(destination, { allowRelativePaths: true })
          ? destination
          : `${baseURL}/error`

        let reason = isClaudeState ? mapClaudeCallbackError(frameworkCode) : INVALID_CALLBACK
        const decision = flow?.decision
        let sameOwnerWon = false
        try {
          const winner = flow?.attemptedUserId ? await findClaudeOwner(flow.sub) : undefined
          sameOwnerWon = !!winner && winner.id === flow?.attemptedUserId
          if (decision?.kind === "conflict" || (winner && !sameOwnerWon)) {
            reason = "already_linked_other_user"
          } else if (flow && decision?.kind === "otp_required") {
            const cookie = intentCookie(ctx)
            const id = await createClaudeOtpIntent({
              sub: flow.sub, email: decision.email, userId: decision.userId, page,
            })
            await ctx.setSignedCookie(cookie.name, id, ctx.context.secret, cookie.attributes)
            reason = "account_not_linked"
          } else if (reason === "account_not_linked") {
            reason = "provider_error"
          }
        } catch {
          ctx.context.logger.error("Unable to complete Claude callback")
          reason = "provider_error"
        }
        if (state?.link && sameOwnerWon && reason === "already_linked_other_user") {
          throw ctx.redirect(state.callbackURL)
        }
        captureFailure(reason, page ?? authPage(safeDestination, baseURL))
        throw ctx.redirect(claudeErrorDestination(safeDestination, baseURL, reason))
      }),
    }, {
      matcher: (ctx) => ctx.path === "/sign-in/email-otp" && !!ctx.context.newSession,
      handler: createAuthMiddleware(async (ctx) => {
        const otpUser = ctx.context.newSession?.user
        if (!otpUser) return
        const cookie = intentCookie(ctx)
        const id = await ctx.getSignedCookie(cookie.name, ctx.context.secret)
        if (!id) return

        try {
          const result = await finalizeClaudeOtpIntent(id, otpUser)
          ctx.setCookie(cookie.name, "", { ...cookie.attributes, maxAge: 0 })
          if (result?.status === "linked") {
            capturePostHogEvent({
              event: "claude_account_linked",
              distinctId: otpUser.id,
              properties: { link_type: "after_otp" },
            })
          } else if (result?.status === "conflict") {
            ctx.setHeader(CLAUDE_OTP_LINK_ERROR_HEADER, "already_linked_other_user")
            captureFailure("already_linked_other_user", result.page)
          }
        } catch {
          ctx.setHeader(CLAUDE_OTP_LINK_ERROR_HEADER, "provider_error")
          ctx.context.logger.error("Unable to finalize Claude account after OTP")
        }
      }),
    }],
  } : undefined,
} satisfies BetterAuthPlugin
