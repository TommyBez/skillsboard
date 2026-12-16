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
  targetUserId?: string
  intent?: { sub: string; email: string; userId: string }
  attemptedUserId?: string
}
const flowByState = new WeakMap<OAuthState, Flow>()
const oauthConfig = getClaudeOAuthConfig()

export function isClaudeSignInEnabled() {
  return oauthConfig !== null
}

const profileSchema = z.object({
  sub: z.string().min(1),
  email: z.string().optional(),
  email_verified: z.boolean().optional(),
  name: z.string().optional(),
  exp: z.number(),
  iat: z.number(),
})

function readIdTokenProfile(idToken: string | undefined) {
  if (!idToken) return null
  const [header, payload] = idToken.split(".")
  try {
    if (JSON.parse(Buffer.from(header, "base64url").toString()).alg !== "ES256") return null
    // genericOAuth verifies the ID token before calling getUserInfo.
    const parsed = profileSchema.safeParse(JSON.parse(Buffer.from(payload, "base64url").toString()))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export const claudeProvider = genericOAuth({
  config: oauthConfig ? [{
    ...oauthConfig,
    providerId: CLAUDE_PROVIDER_ID,
    scopes: ["openid", "email", "profile"],
    tokenEndpointAuth: { method: "client_secret_post" },
    requireIdTokenVerification: true,
    disableProviderLogout: true,
    accountSubject: ({ profile }) => profile.id ?? "",
    async getUserInfo({ idToken }) {
      const state = await getOAuthState()
      if (state?.serverContext?.provider !== CLAUDE_PROVIDER_ID) return null
      const profile = readIdTokenProfile(idToken)
      if (!profile) return null

      const owner = await findClaudeOwner(profile.sub)
      const normalized = asciiEmail(profile.email)
      const email = normalized && z.email().safeParse(normalized).success ? normalized : null
      const localUser = !owner && email ? await findClaudeEmailMatch(email) : undefined
      const emailVerified = profile.email_verified === true
      const targetUserId = state.link?.userId ?? localUser?.id
      const decision = claudeLinkDecision({
        ownerId: owner?.id,
        selectedUserId: state.link?.userId,
        email,
        emailVerified,
        localUser,
      })
      flowByState.set(state, {
        sub: profile.sub,
        decision,
        targetUserId,
        intent: decision === "otp_required" && !emailVerified && !state.link && email && localUser
          ? { sub: profile.sub, email, userId: localUser.id }
          : undefined,
      })
      if (decision === "conflict" || decision === "invalid_email") return null
      if (state.link && decision === "otp_required") return null

      const profileEmail = email ?? owner?.email
      if (!profileEmail) return null
      return {
        id: profile.sub,
        email: profileEmail,
        emailVerified: email !== null && emailVerified,
        name: profile.name || profileEmail.split("@")[0],
      }
    },
  }] : [],
})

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
    if (flow?.targetUserId && flow.targetUserId !== user.id) {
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
    properties: { page, reason },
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
        if (!ctx.context.socialProviders.some(({ id }) => id === CLAUDE_PROVIDER_ID)) {
          const { baseURL } = ctx.context
          const destination = ctx.body.errorCallbackURL ?? `${baseURL}/error`
          if (!ctx.context.isTrustedOrigin(destination, { allowRelativePaths: true })) {
            throw new APIError("FORBIDDEN", { code: "INVALID_ERROR_CALLBACK_URL" })
          }
          captureFailure("provider_error", authPage(destination, baseURL))
          throw ctx.redirect(claudeErrorDestination(destination, baseURL, "provider_error"))
        }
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
        if (!error) return
        // Better Auth still parses and consumes state before redirecting on the error.
        return { context: { query: { ...ctx.query, error, error_description: "" } } }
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
          if (flow?.decision === "auto_link" && flow.attemptedUserId) {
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
        const winner = flow?.attemptedUserId ? await findClaudeOwner(flow.sub) : undefined
        if (flow?.decision === "conflict" || (winner && winner.id !== flow?.attemptedUserId)) {
          reason = "already_linked_other_user"
        } else if (flow?.decision === "otp_required") {
          reason = "account_not_linked"
        }

        if (reason === "account_not_linked" && flow?.intent) {
          try {
            const cookie = intentCookie(ctx)
            const id = await createClaudeOtpIntent({ ...flow.intent, page })
            await ctx.setSignedCookie(cookie.name, id, ctx.context.secret, cookie.attributes)
          } catch {
            ctx.context.logger.error("Unable to persist Claude OTP intent")
            reason = "provider_error"
          }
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
