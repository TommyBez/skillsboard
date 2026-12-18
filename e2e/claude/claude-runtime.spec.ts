import { createHash, randomBytes, randomUUID } from "node:crypto"
import { expect, test, type APIRequestContext } from "@playwright/test"
import { decodeJwt } from "jose"

import { CLAUDE_OTP_ATTEMPT_HEADER, CLAUDE_OTP_LINK_ERROR_HEADER, CLAUDE_PROVIDER_ID } from "../../lib/claude-auth/contract"
import { claudeOtpAttemptId } from "../../lib/claude-auth/entry-result"
import { finalizeClaudeOtpIntent, readClaudeOtpIntent } from "../../lib/claude-auth/ownership"
import { pool } from "../../lib/db"

const origin = process.env.BETTER_AUTH_URL ?? "http://localhost:3100"
const fixture = `http://127.0.0.1:${process.env.CLAUDE_OIDC_FIXTURE_PORT ?? "3417"}`
const databaseURL = process.env.DATABASE_URL
if (!databaseURL || !["localhost", "127.0.0.1"].includes(new URL(databaseURL).hostname)) {
  throw new Error("Claude runtime tests require a disposable local PostgreSQL database")
}
test.afterAll(() => pool.end())

const successPath = "/consent?client_id=fixture&state=state&redirect_uri=http%3A%2F%2Flocalhost%2Fcb"
const newUserPath = "/invite/fixture?returnTo=%2Flibrary"
const errorPath = "/sign-up?client_id=fixture&state=state&returnTo=%2Finvite%2Ffixture"

function identity(prefix: string) {
  const sub = `${prefix}-${randomUUID()}`
  return { sub, email: `${sub}@skillsboard.invalid` }
}

const clientIps = new WeakMap<APIRequestContext, string>()
function clientHeaders(browser: APIRequestContext) {
  let ip = clientIps.get(browser)
  if (!ip) {
    ip = `10.${[...randomBytes(3)].join(".")}`
    clientIps.set(browser, ip)
  }
  return { origin, "x-forwarded-for": ip }
}

function post(browser: APIRequestContext, path: string, data: object, headers?: Record<string, string>) {
  return browser.post(`/api/auth/${path}`, {
    data, headers: { ...clientHeaders(browser), ...headers }, maxRedirects: 0,
  })
}

async function start(
  browser: APIRequestContext,
  claims: { sub: string; email: string | null; email_verified?: true | null; name?: string | null },
  mode?: string,
  options?: { callbackURL?: string; errorCallbackURL?: string; oauth_query?: string },
  headers?: Record<string, string>,
) {
  const response = await post(browser, "sign-in/social", {
    provider: CLAUDE_PROVIDER_ID,
    callbackURL: successPath,
    newUserCallbackURL: newUserPath,
    errorCallbackURL: errorPath,
    disableRedirect: true,
    scopes: ["offline_access", "extra"],
    loginHint: JSON.stringify({ claims, mode }),
    ...options,
  }, headers)
  expect(response.status()).toBe(200)
  const { url } = await response.json()
  expect(new URL(url).searchParams.get("scope")).toBe("openid email profile")
  const authorized = await browser.get(url, { maxRedirects: 0, headers: clientHeaders(browser) })
  expect(authorized.status()).toBe(302)
  return authorized.headers().location
}

async function callback(browser: APIRequestContext, url: string, timeout?: number, headers?: Record<string, string>) {
  const response = await browser.get(url, {
    maxRedirects: 0, headers: { ...clientHeaders(browser), ...headers }, timeout,
  })
  expect(response.status()).toBe(302)
  return new URL(response.headers().location, origin)
}

function claudeResult(destination: URL) {
  const token = destination.searchParams.get("claude_error")
  if (!token) throw new Error("Missing Claude entry result")
  return decodeJwt<{ error: string; attemptId?: string }>(token)
}

function expectError(destination: URL, reason: string) {
  expect(destination.origin).toBe(origin)
  expect(destination.pathname).toBe("/sign-up")
  expect(destination.searchParams.get("state")).toBe("state")
  expect(destination.searchParams.get("client_id")).toBe("fixture")
  expect(destination.searchParams.get("returnTo")).toBe("/invite/fixture")
  expect(claudeResult(destination).error).toBe(reason)
  expect(destination.searchParams.has("error")).toBe(false)
  expect(destination.searchParams.has("error_description")).toBe(false)
  expect(destination.href).not.toContain("%40")
  return claudeResult(destination).attemptId
}

async function startMcpAuthorization(browser: APIRequestContext) {
  const clientRedirect = "http://127.0.0.1:39101/callback"
  const state = randomUUID()
  const registration = await post(browser, "oauth2/register", {
    client_name: "Fixture MCP client",
    application_type: "native",
    redirect_uris: [clientRedirect],
    response_types: ["code"],
    grant_types: ["authorization_code"],
    token_endpoint_auth_method: "none",
    scope: "skills:read",
  })
  expect(registration.status()).toBeLessThan(300)
  const { client_id: clientId } = await registration.json()
  const challenge = createHash("sha256").update(randomBytes(32)).digest("base64url")
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: clientRedirect,
    scope: "skills:read",
    resource: `${origin}/api/mcp`,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  })
  const authorization = await browser.get(`/api/auth/oauth2/authorize?${params}`, { maxRedirects: 0 })
  return { authorization, clientId, clientRedirect, state }
}

async function sendOtp(browser: APIRequestContext, email: string) {
  const response = await post(browser, "email-otp/send-verification-otp", { email, type: "sign-in" })
  expect(response.status()).toBe(200)
}

async function otp(browser: APIRequestContext, email: string, attemptId?: string) {
  await sendOtp(browser, email)
  const signIn = await post(browser, "sign-in/email-otp", { email, otp: "123456" },
    attemptId ? { [CLAUDE_OTP_ATTEMPT_HEADER]: attemptId } : undefined)
  expect(signIn.status()).toBe(200)
  return { userId: (await signIn.json()).user.id as string, response: signIn }
}

async function currentUser(browser: APIRequestContext) {
  const session = await browser.get("/api/auth/get-session", { headers: clientHeaders(browser) })
  expect(session.status()).toBe(200)
  return (await session.json())?.user ?? null
}

async function ownerIds(sub: string) {
  const { rows } = await pool.query<{ userId: string }>(
    'SELECT "userId" FROM "account" WHERE "providerId" = $1 AND "accountId" = $2',
    [CLAUDE_PROVIDER_ID, sub],
  )
  return rows.map(({ userId }) => userId)
}

test("stalled JWKS leaves OTP and session routes responsive", async ({ request, playwright }) => {
  const authorized = await start(request, { ...identity("slow-jwks"), email_verified: true }, "stalled_jwks")
  const pendingCallback = callback(request, authorized)
  const other = await playwright.request.newContext({ baseURL: origin, timeout: 1_500 })
  try {
    await expect.poll(async () => {
      const status = await other.get(`${fixture}/health`)
      return (await status.json()).stalledJwksRequests
    }, { timeout: 1_500 }).toBe(1)
    const email = identity("otp-during-jwks").email
    const [session] = await Promise.all([currentUser(other), sendOtp(other, email)])
    expect(session).toBeNull()
  } finally {
    await other.dispose()
    expectError(await pendingCallback, "provider_error")
  }
})

test("new user and returning subject use their respective callback URLs", async ({ request, playwright }) => {
  const claims = identity("new")
  const login = await callback(request, await start(request, { ...claims, name: "Claude Fixture", email_verified: true }))
  expect(login.href).toBe(origin + newUserPath)
  const owner = await currentUser(request)
  expect(owner).toMatchObject({ email: claims.email, name: "Claude Fixture", emailVerified: true })
  expect(await ownerIds(claims.sub)).toEqual([owner.id])
  const credentials = await pool.query(
    'SELECT "accessToken", "refreshToken", "idToken" FROM "account" WHERE "providerId" = $1 AND "accountId" = $2',
    [CLAUDE_PROVIDER_ID, claims.sub],
  )
  expect(credentials.rows).toEqual([{ accessToken: null, refreshToken: null, idToken: null }])

  const returning = await playwright.request.newContext({ baseURL: origin })
  try {
    const other = identity("other-email")
    await otp(returning, other.email)
    const again = await callback(returning, await start(returning, {
      sub: claims.sub, email: other.email, email_verified: true,
    }))
    expect(again.href).toBe(origin + successPath)
    expect(await currentUser(returning)).toMatchObject({ id: owner.id, email: claims.email })
    const nullClaims = await callback(returning, await start(returning, {
      sub: claims.sub, email: null, email_verified: null, name: null,
    }))
    expect(nullClaims.href).toBe(origin + successPath)
    expect(await currentUser(returning)).toMatchObject({ id: owner.id, name: "Claude Fixture" })
    expect((await otp(returning, claims.email)).userId).toBe(owner.id)
    expect(await ownerIds(claims.sub)).toEqual([owner.id])
  } finally {
    await returning.dispose()
  }
})

test("returning Claude sign-in completes an already-consented MCP redirect in the callback", async ({ request, playwright }) => {
  const claims = { ...identity("mcp-return"), email_verified: true as const }
  const first = await playwright.request.newContext({ baseURL: origin })
  let ownerId: string
  try {
    await callback(first, await start(first, claims))
    ownerId = (await currentUser(first)).id
  } finally {
    await first.dispose()
  }

  const { authorization, clientId, clientRedirect, state } = await startMcpAuthorization(request)
  expect(authorization.status()).toBe(302)
  const login = new URL(authorization.headers().location, origin)
  expect(login.pathname).toBe("/sign-in")
  await pool.query(
    'INSERT INTO "oauthConsent" (id, "userId", "clientId", scopes, resources) VALUES ($1, $2, $3, $4, $5)',
    [randomUUID(), ownerId, clientId, JSON.stringify(["skills:read"]), JSON.stringify([`${origin}/api/mcp`])],
  )

  const authorized = await start(request, claims, undefined, {
    callbackURL: "/library",
    errorCallbackURL: login.pathname + login.search,
    oauth_query: login.search.slice(1),
  })
  const response = await request.get(authorized, {
    maxRedirects: 0,
    headers: { ...clientHeaders(request), accept: "text/html" },
  })
  expect(response.status()).toBe(302)
  const redirect = new URL(response.headers().location)
  expect(redirect.origin + redirect.pathname).toBe(clientRedirect)
  expect(redirect.searchParams.get("state")).toBe(state)
  expect(redirect.searchParams.has("code")).toBe(true)
  expect(await currentUser(request)).toMatchObject({ id: ownerId })

  const replay = await callback(request, authorized)
  expect(replay.searchParams.get("error")).toBe("invalid_callback")
})

test("a Claude denial stays a failure when a session already exists", async ({ request }) => {
  const claims = identity("denied-with-session")
  const redirect = await start(request, claims, "access_denied")
  const { userId } = await otp(request, identity("different-session").email)

  expectError(await callback(request, redirect), "access_denied")
  expect(await currentUser(request)).toMatchObject({ id: userId })
  expect(await ownerIds(claims.sub)).toEqual([])
})

test("name defaults to the email local part; verified emails link to the same user", async ({ request }) => {
  const fresh = identity("name")
  await callback(request, await start(request, { ...fresh, email_verified: true }))
  expect((await currentUser(request)).name).toBe(fresh.email.split("@")[0])

  const claims = identity("auto")
  const { userId } = await otp(request, claims.email)
  const login = await callback(request, await start(request, {
    ...claims, email: claims.email.toUpperCase(), email_verified: true,
  }))
  expect(login.href).toBe(origin + successPath)
  expect(await currentUser(request)).toMatchObject({ id: userId })
  expect(await ownerIds(claims.sub)).toEqual([userId])
})

for (const mode of ["same_email", "different_email", "expired", "consumed", "conflict", "tampered_cookie"] as const) {
  test(`unverified Claude email falls back to OTP (${mode})`, async ({ request, playwright }) => {
    const setup = await playwright.request.newContext({ baseURL: origin })
    const claims = identity(mode)
    let userId: string
    try {
      userId = (await otp(setup, claims.email)).userId
    } finally {
      await setup.dispose()
    }

    const attemptId = expectError(await callback(request, await start(request, claims)), "account_not_linked")
    expect(await currentUser(request)).toBeNull()
    expect(await ownerIds(claims.sub)).toEqual([])

    const storage = await request.storageState()
    const intentCookie = storage.cookies.find(({ name }) => name.endsWith(`.claude_otp_intent.${attemptId}`))
    expect(intentCookie?.httpOnly).toBe(true)
    if (!intentCookie) throw new Error("Missing signed Claude intent cookie")
    expect(intentCookie.value).not.toContain(claims.email)
    expect(intentCookie.expires).toBeGreaterThan(Date.now() / 1000 + 300)
    expect(decodeURIComponent(intentCookie.value.split(".")[0])).toBe(attemptId)
    const intentId = `claude-otp:${attemptId}`
    const intent = await pool.query<{ value: string }>(
      'SELECT value FROM "verification" WHERE id = $1', [intentId],
    )
    expect(JSON.parse(intent.rows[0].value)).toMatchObject({ ...claims, userId })

    await sendOtp(request, claims.email)
    const badOtp = await post(request, "sign-in/email-otp", { email: claims.email, otp: "wrong" })
    expect(badOtp.status()).toBe(400)
    expect(await currentUser(request)).toBeNull()
    expect(await ownerIds(claims.sub)).toEqual([])

    let otherOwnerId: string | undefined
    if (mode === "conflict") {
      const other = await playwright.request.newContext({ baseURL: origin })
      try {
        const profile = { sub: claims.sub, email: identity("winner").email, email_verified: true as const }
        await callback(other, await start(other, profile))
        otherOwnerId = (await currentUser(other)).id
      } finally {
        await other.dispose()
      }
    }
    if (mode === "expired") {
      const id = claudeOtpAttemptId.parse(attemptId)
      expect(await readClaudeOtpIntent(id)).toMatchObject({ ...claims, userId })
      await pool.query('UPDATE "verification" SET "expiresAt" = now() - interval \'1 minute\' WHERE id = $1', [intentId])
      expect(await readClaudeOtpIntent(id)).toBeNull()
      expect(await finalizeClaudeOtpIntent(id, { id: userId, email: claims.email, emailVerified: true }))
        .toEqual({ status: "unavailable" })
      expect((await pool.query('SELECT id FROM "verification" WHERE id = $1', [intentId])).rowCount).toBe(1)
    }

    if (mode === "consumed") {
      await pool.query('DELETE FROM "verification" WHERE id = $1', [intentId])
    }

    const otpEmail = mode === "different_email" ? identity("different").email : claims.email
    const signedIn = mode === "tampered_cookie"
      ? await (async () => {
          intentCookie.value = `${intentCookie.value.slice(0, -4)}ABCD`
          const tampered = await playwright.request.newContext({ baseURL: origin, storageState: storage })
          try {
            return await otp(tampered, otpEmail, attemptId)
          } finally {
            await tampered.dispose()
          }
        })()
      : await otp(request, otpEmail, attemptId)
    if (mode === "conflict") {
      expect(signedIn.response.headers()[CLAUDE_OTP_LINK_ERROR_HEADER]).toBe("already_linked_other_user")
    }
    if (mode === "expired" || mode === "consumed") {
      expect(signedIn.response.headers()[CLAUDE_OTP_LINK_ERROR_HEADER]).toBe("intent_unavailable")
      expect(await currentUser(request)).toMatchObject({ id: userId })
      expect((await request.storageState()).cookies.some(({ name }) => name.endsWith(`.claude_otp_intent.${attemptId}`)))
        .toBe(false)
    }
    expect(await ownerIds(claims.sub)).toEqual(
      mode === "same_email" ? [userId] : otherOwnerId ? [otherOwnerId] : [],
    )

    if (mode !== "tampered_cookie") {
      const consumed = await pool.query('SELECT id FROM "verification" WHERE id = $1', [intentId])
      expect(consumed.rowCount).toBe(0)
    }
    if (mode === "different_email") {
      await otp(request, claims.email)
      expect(await ownerIds(claims.sub)).toEqual([])
    }
  })
}

test("concurrent OTP claims leave exactly one owner for a Claude subject", async ({ request, playwright }) => {
  const other = await playwright.request.newContext({ baseURL: origin })
  try {
    const first = identity("race-first")
    const second = { ...identity("race-second"), sub: first.sub }
    const users = await Promise.all([otp(request, first.email), otp(other, second.email)])
    const firstAttempt = expectError(await callback(request, await start(request, first)), "account_not_linked")
    const secondAttempt = expectError(await callback(other, await start(other, second)), "account_not_linked")

    const results = await Promise.all([otp(request, first.email, firstAttempt), otp(other, second.email, secondAttempt)])
    const owners = await ownerIds(first.sub)
    expect(owners).toHaveLength(1)
    expect(users.map(({ userId }) => userId)).toContain(owners[0])
    expect(results.map(({ response }) => response.headers()[CLAUDE_OTP_LINK_ERROR_HEADER]))
      .toContain("already_linked_other_user")
  } finally {
    await other.dispose()
  }
})

test("a verified Claude email alone cannot link to an unverified local user", async ({ request }) => {
  const claims = identity("unverified-local")
  await pool.query(
    'INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, $2, $3, false)',
    [randomUUID(), "Unverified fixture", claims.email],
  )
  const attemptId = expectError(await callback(request, await start(request, { ...claims, email_verified: true })),
    "account_not_linked")
  expect(await currentUser(request)).toBeNull()
  expect(await ownerIds(claims.sub)).toEqual([])
  const { userId } = await otp(request, claims.email, attemptId)
  expect(await ownerIds(claims.sub)).toEqual([userId])
})

async function cancelBlockedQuery(relation: "account" | "session" | "verification", mode: string) {
  await expect.poll(async () => {
    const canceled = await pool.query<{ canceled: boolean }>(
      "SELECT pg_cancel_backend(pid) AS canceled FROM pg_locks " +
      "WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database()) " +
      "AND relation = $1::regclass AND mode = $2 AND NOT granted",
      [relation, mode],
    )
    return canceled.rows.some(({ canceled }) => canceled)
  }, { timeout: 5_000 }).toBe(true)
}

for (const failure of ["profile lookup", "session creation"] as const) {
  test(`a failed ${failure} redirects with provider_error`, async ({ request, playwright }) => {
    const claims = { ...identity("db-failure"), email_verified: true as const }
    const failSession = failure === "session creation"
    let ownerId: string | undefined
    if (failSession) {
      const first = await playwright.request.newContext({ baseURL: origin })
      try {
        expect((await callback(first, await start(first, claims))).href).toBe(origin + newUserPath)
        ownerId = (await currentUser(first)).id
      } finally {
        await first.dispose()
      }
    }

    const redirect = await start(request, claims)
    const locker = await pool.connect()
    await locker.query("BEGIN")
    let pending: ReturnType<typeof callback> | undefined
    try {
      if (failSession) await locker.query('LOCK TABLE "session" IN SHARE ROW EXCLUSIVE MODE')
      else await locker.query('LOCK TABLE "account" IN ACCESS EXCLUSIVE MODE')
      pending = callback(request, redirect)
      await cancelBlockedQuery(
        failSession ? "session" : "account",
        failSession ? "RowExclusiveLock" : "AccessShareLock",
      )
      expectError(await pending, "provider_error")
    } finally {
      await locker.query("ROLLBACK")
      locker.release()
      await pending?.catch(() => undefined)
    }
    expect(await currentUser(request)).toBeNull()
    expect(await ownerIds(claims.sub)).toEqual(ownerId ? [ownerId] : [])
  })
}

test("a failed OAuth state lookup returns to sign-in without a recovered destination", async ({ request }) => {
  const claims = { ...identity("state-lookup"), email_verified: true as const }
  const redirect = await start(request, claims)
  const locker = await pool.connect()
  await locker.query("BEGIN")
  let pending: ReturnType<typeof callback> | undefined
  try {
    await locker.query('LOCK TABLE "verification" IN ACCESS EXCLUSIVE MODE')
    pending = callback(request, redirect)
    await cancelBlockedQuery("verification", "AccessShareLock")
    const destination = await pending
    expect(destination.pathname).toBe("/sign-in")
    expect(claudeResult(destination).error).toBe("provider_error")
  } finally {
    await locker.query("ROLLBACK")
    locker.release()
    await pending?.catch(() => undefined)
  }
  expect(await currentUser(request)).toBeNull()
  expect(await ownerIds(claims.sub)).toEqual([])
})

test("a stalled token endpoint returns provider_error within six seconds", async ({ request }) => {
  const claims = { ...identity("slow-token"), email_verified: true as const }
  const redirect = await start(request, claims, "stalled_token")
  expectError(await callback(request, redirect, 6_000), "provider_error")
  const health = await request.get(`${fixture}/health`)
  expect((await health.json()).stalledTokenRequests).toBe(1)
  expect(await currentUser(request)).toBeNull()
  expect(await ownerIds(claims.sub)).toEqual([])
})

test("Claude explicit linking is unavailable even to a signed-in user", async ({ request }) => {
  const claims = identity("explicit-disabled")
  await otp(request, claims.email)
  for (const idToken of [undefined, { token: "client-supplied" }]) {
    const response = await post(request, "link-social", {
      provider: CLAUDE_PROVIDER_ID, callbackURL: successPath, idToken,
    })
    expect(response.status()).toBe(404)
    expect((await response.json()).code).toBe("PROVIDER_NOT_FOUND")
  }
  expect(await ownerIds(claims.sub)).toEqual([])
})

test("a new unverified email stays anonymous until OTP and then keeps its Claude link", async ({ request }) => {
  const claims = identity("new-unverified")
  const attemptId = expectError(await callback(request, await start(request, claims)), "account_not_linked")
  expect(await currentUser(request)).toBeNull()
  expect(await ownerIds(claims.sub)).toEqual([])
  expect((await pool.query('SELECT id FROM "user" WHERE email = $1', [claims.email])).rowCount).toBe(0)

  const inviterId = randomUUID()
  const organizationId = randomUUID()
  const invitationId = randomUUID()
  await pool.query(
    'INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, $2, $3, true)',
    [inviterId, "Fixture inviter", identity("inviter").email],
  )
  await pool.query(
    'INSERT INTO "organization" (id, name, slug, "createdAt") VALUES ($1, $2, $1, now())',
    [organizationId, "Fixture team"],
  )
  await pool.query(
    'INSERT INTO "invitation" (id, "organizationId", email, role, "inviterId", "expiresAt") VALUES ($1, $2, $3, $4, $5, $6)',
    [invitationId, organizationId, claims.email, "member", inviterId, new Date(Date.now() + 3_600_000)],
  )
  const acceptance = await post(request, "organization/accept-invitation", { invitationId })
  expect(acceptance.status()).toBe(401)
  const invitation = await pool.query('SELECT status FROM "invitation" WHERE id = $1', [invitationId])
  expect(invitation.rows[0].status).toBe("pending")

  const { authorization } = await startMcpAuthorization(request)
  expect(authorization.status()).toBe(302)
  const login = new URL(authorization.headers().location, origin)
  expect(login.origin).toBe(origin)
  expect(login.pathname).toBe("/sign-in")
  expect(login.searchParams.has("code")).toBe(false)

  const { userId } = await otp(request, claims.email, attemptId)
  expect(await currentUser(request)).toMatchObject({ id: userId, emailVerified: true })
  expect(await ownerIds(claims.sub)).toEqual([userId])
  await otp(request, claims.email)
  expect(await ownerIds(claims.sub)).toEqual([userId])
})

test("Unicode cannot match an ASCII user's email", async ({ request }) => {
  const claims = identity("kelvin")
  await otp(request, claims.email)
  const initial = await currentUser(request)
  const unicode = { ...claims, email: claims.email.replace("k", "K"), email_verified: true as const }
  expectError(await callback(request, await start(request, unicode)), "provider_error")
  expect(await ownerIds(claims.sub)).toEqual([])
  expect(await currentUser(request)).toMatchObject({ id: initial.id })
})

for (const [mode, reason] of [
  ["access_denied", "access_denied"],
  ["missing_iss", "invalid_callback"],
  ["wrong_iss", "invalid_callback"],
  ["missing_token", "provider_error"],
  ["wrong_alg", "provider_error"],
  ["wrong_nonce", "provider_error"],
  ["token_error", "provider_error"],
  ["malformed_token", "provider_error"],
  ["invalid_token_shape", "provider_error"],
]) {
  test(`OIDC failure ${mode} returns ${reason}`, async ({ request }) => {
    const claims = identity(mode)
    expectError(await callback(request, await start(request, claims, mode)), reason)
    expect(await currentUser(request)).toBeNull()
    expect(await ownerIds(claims.sub)).toEqual([])
  })
}

test("omitting the error callback falls back to sign-in", async ({ request }) => {
  const claims = { ...identity("default-error-page"), email_verified: true as const }
  const redirect = await start(request, claims, "token_error", { errorCallbackURL: undefined })
  const destination = await callback(request, redirect)
  expect(destination.pathname).toBe("/sign-in")
  expect(claudeResult(destination).error).toBe("provider_error")
})

test("DNT and GPC suppress server events while the local sink receives control events", async ({ request, playwright }) => {
  async function sinkEvents(): Promise<Array<{ event: string; distinct_id: string }>> {
    const response = await request.get(`${fixture}/analytics/events`)
    expect(response.status()).toBe(200)
    return response.json()
  }

  async function completeControlSignUp(prefix: string) {
    const browser = await playwright.request.newContext({ baseURL: origin })
    try {
      const claims = { ...identity(prefix), email_verified: true as const }
      expect((await callback(browser, await start(browser, claims))).href).toBe(origin + newUserPath)
      const sessionUser = await currentUser(browser)
      expect(sessionUser).toMatchObject({ email: claims.email })
      const event = { event: "user_signed_up", distinct_id: sessionUser.id as string }
      await expect.poll(sinkEvents).toContainEqual(event)
      return event
    } finally {
      await browser.dispose()
    }
  }

  const firstControl = await completeControlSignUp("analytics-control-first")
  const baseline = (await sinkEvents()).findIndex(
    (event) => event.event === firstControl.event && event.distinct_id === firstControl.distinct_id,
  ) + 1

  for (const [phase, signal] of [["start", "DNT"], ["callback", "Sec-GPC"]] as const) {
    const headers = { [signal]: "1" }
    const startHeaders = phase === "start" ? headers : undefined
    const callbackHeaders = phase === "callback" ? headers : undefined
    const browser = await playwright.request.newContext({ baseURL: origin })
    try {
      const claims = { ...identity("privacy-signal"), email_verified: true as const }
      const redirect = await start(browser, claims, undefined, undefined, startHeaders)
      expect((await callback(browser, redirect, undefined, callbackHeaders)).href).toBe(origin + newUserPath)
      expect(await currentUser(browser)).toMatchObject({ email: claims.email })
    } finally {
      await browser.dispose()
    }

    const anonymous = await playwright.request.newContext({ baseURL: origin })
    try {
      const denied = await start(anonymous, identity("privacy-denied"), "access_denied", undefined, startHeaders)
      expectError(await callback(anonymous, denied, undefined, callbackHeaders), "access_denied")
      expect(await currentUser(anonymous)).toBeNull()
    } finally {
      await anonymous.dispose()
    }
  }

  const claims = identity("privacy-otp")
  const redirect = await start(request, claims, undefined, undefined, { "Sec-GPC": "1" })
  const attemptId = expectError(await callback(request, redirect), "account_not_linked")
  const { cookies } = await request.storageState()
  const intent = cookies.find(({ name }) => name.endsWith(`.claude_otp_intent.${attemptId}`))
  if (!intent) throw new Error("Missing signed Claude intent cookie")
  const id = `claude-otp:${attemptId}`
  const { rows } = await pool.query<{ value: string }>('SELECT value FROM "verification" WHERE id = $1', [id])
  expect(JSON.parse(rows[0].value)).toMatchObject({ analyticsOptOut: true })
  const { userId } = await otp(request, claims.email, attemptId)
  expect(await ownerIds(claims.sub)).toEqual([userId])

  // The next event sent through the same SDK queue is the delivery barrier.
  const finalControl = await completeControlSignUp("analytics-control-final")
  expect((await sinkEvents()).slice(baseline)).toEqual([finalControl])
})

test("a duplicate email during user creation stays a recoverable provider failure", async ({ request }) => {
  const claims = {
    ...identity("duplicate-email"),
    email: "claude-fixture-log-email@skillsboard.invalid",
    email_verified: true as const,
  }
  await pool.query('DELETE FROM "user" WHERE email = $1', [claims.email])
  const redirect = await start(request, claims)
  const locker = await pool.connect()
  await locker.query("BEGIN")
  let pending: ReturnType<typeof callback> | undefined
  try {
    await locker.query('LOCK TABLE "user" IN SHARE ROW EXCLUSIVE MODE')
    pending = callback(request, redirect)
    await expect.poll(async () => {
      const locks = await pool.query(
        "SELECT pid FROM pg_locks WHERE relation = 'user'::regclass AND mode = 'RowExclusiveLock' AND NOT granted",
      )
      return locks.rowCount
    }, { timeout: 5_000 }).toBe(1)
    await locker.query(
      'INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, $2, $3, true)',
      [randomUUID(), "Fixture concurrent user", claims.email],
    )
    await locker.query("COMMIT")
    expectError(await pending, "provider_error")
  } finally {
    await locker.query("ROLLBACK")
    locker.release()
    await pending?.catch(() => undefined)
  }
  expect(await currentUser(request)).toBeNull()
  expect(await ownerIds(claims.sub)).toEqual([])
})

test("a callback without recoverable state stays on the app", async ({ request }) => {
  const url = await callback(request,
    "/api/auth/callback/claude?state=CLAUDE_FIXTURE_LOG_STATE_SENTINEL&code=bogus&errorCallbackURL=https://example.invalid",
  )
  expect(url.href).toBe(`${origin}/api/auth/error?error=invalid_callback`)
})

test("recoverable state with missing cookie uses the validated error callback", async ({ request, playwright }) => {
  const authorized = await start(request, identity("no-cookie"))
  const other = await playwright.request.newContext({ baseURL: origin })
  try {
    expectError(await callback(other, authorized), "invalid_callback")
  } finally {
    await other.dispose()
  }
})

test("the three destination URLs use Better Auth trusted origins", async ({ request }) => {
  for (const field of ["callbackURL", "newUserCallbackURL", "errorCallbackURL"]) {
    const response = await post(request, "sign-in/social", {
      provider: CLAUDE_PROVIDER_ID,
      [field]: "https://example.invalid/",
    })
    expect(response.status()).toBe(403)
    expect(response.headers().location).toBeUndefined()
  }
})

test("Claude sign-in rejects an ID token submitted by the client", async ({ request }) => {
  const response = await post(request, "sign-in/social", {
    provider: CLAUDE_PROVIDER_ID,
    idToken: { token: "client-supplied" },
  })
  expect(response.status()).toBe(400)
  expect((await response.json()).code).toBe("CLAUDE_CODE_FLOW_REQUIRED")
})
