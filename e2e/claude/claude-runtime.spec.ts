import { createHash, randomBytes, randomUUID } from "node:crypto"
import { expect, test, type APIRequestContext } from "@playwright/test"
import { Pool } from "pg"

import { CLAUDE_OTP_LINK_ERROR_HEADER, CLAUDE_PROVIDER_ID } from "../../lib/claude-auth/contract"

const origin = process.env.BETTER_AUTH_URL ?? "http://localhost:3100"
const databaseURL = process.env.DATABASE_URL
if (!databaseURL || !["localhost", "127.0.0.1"].includes(new URL(databaseURL).hostname)) {
  throw new Error("Claude runtime tests require a disposable local PostgreSQL database")
}
const pool = new Pool({ connectionString: databaseURL })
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

function post(browser: APIRequestContext, path: string, data: object) {
  return browser.post(`/api/auth/${path}`, { data, headers: clientHeaders(browser), maxRedirects: 0 })
}

async function start(
  browser: APIRequestContext,
  claims: { sub: string; email: string | null; email_verified?: true | null; name?: string | null },
  mode?: string,
  path = "sign-in/social",
) {
  const response = await post(browser, path, {
    provider: CLAUDE_PROVIDER_ID,
    callbackURL: successPath,
    newUserCallbackURL: newUserPath,
    errorCallbackURL: errorPath,
    disableRedirect: true,
    scopes: ["offline_access", "extra"],
    loginHint: JSON.stringify({ claims, mode }),
  })
  expect(response.status()).toBe(200)
  const { url } = await response.json()
  expect(new URL(url).searchParams.get("scope")).toBe("openid email profile")
  const authorized = await browser.get(url, { maxRedirects: 0, headers: clientHeaders(browser) })
  expect(authorized.status()).toBe(302)
  return authorized.headers().location
}

async function callback(browser: APIRequestContext, url: string) {
  const response = await browser.get(url, { maxRedirects: 0, headers: clientHeaders(browser) })
  expect(response.status()).toBe(302)
  return new URL(response.headers().location, origin)
}

function expectError(destination: URL, reason: string) {
  expect(destination.origin).toBe(origin)
  expect(destination.pathname).toBe("/sign-up")
  expect(destination.searchParams.get("state")).toBe("state")
  expect(destination.searchParams.get("client_id")).toBe("fixture")
  expect(destination.searchParams.get("returnTo")).toBe("/invite/fixture")
  expect(destination.searchParams.getAll("error")).toEqual([reason])
  expect(destination.searchParams.has("error_description")).toBe(false)
  expect(destination.href).not.toContain("%40")
}

async function sendOtp(browser: APIRequestContext, email: string) {
  const response = await post(browser, "email-otp/send-verification-otp", { email, type: "sign-in" })
  expect(response.status()).toBe(200)
}

async function otp(browser: APIRequestContext, email: string) {
  await sendOtp(browser, email)
  const signIn = await post(browser, "sign-in/email-otp", { email, otp: "123456" })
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

test("stalled discovery and JWKS leave OTP and session routes responsive", async ({ request, playwright }) => {
  const fixture = `http://127.0.0.1:${process.env.CLAUDE_OIDC_FIXTURE_PORT ?? "3417"}`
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
    const status = await other.get(`${fixture}/health`)
    expect((await status.json()).discoveryRequests).toBe(0)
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

for (const mode of ["same_email", "different_email", "expired", "conflict", "tampered_cookie"] as const) {
  test(`unverified Claude email falls back to OTP (${mode})`, async ({ request, playwright }) => {
    const setup = await playwright.request.newContext({ baseURL: origin })
    const claims = identity(mode)
    let userId: string
    try {
      userId = (await otp(setup, claims.email)).userId
    } finally {
      await setup.dispose()
    }

    expectError(await callback(request, await start(request, claims)), "account_not_linked")
    expect(await currentUser(request)).toBeNull()
    expect(await ownerIds(claims.sub)).toEqual([])

    const storage = await request.storageState()
    const intentCookie = storage.cookies.find(({ name }) => name.endsWith(".claude_otp_intent"))
    expect(intentCookie?.httpOnly).toBe(true)
    if (!intentCookie) throw new Error("Missing signed Claude intent cookie")
    expect(intentCookie.value).not.toContain(claims.email)
    const intentId = decodeURIComponent(intentCookie.value.split(".")[0])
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
      await pool.query('UPDATE "verification" SET "expiresAt" = now() WHERE id = $1', [intentId])
    }

    const otpEmail = mode === "different_email" ? identity("different").email : claims.email
    const signedIn = mode === "tampered_cookie"
      ? await (async () => {
          intentCookie.value = `${intentCookie.value.slice(0, -4)}ABCD`
          const tampered = await playwright.request.newContext({ baseURL: origin, storageState: storage })
          try {
            return await otp(tampered, otpEmail)
          } finally {
            await tampered.dispose()
          }
        })()
      : await otp(request, otpEmail)
    if (mode === "conflict") {
      expect(signedIn.response.headers()[CLAUDE_OTP_LINK_ERROR_HEADER]).toBe("already_linked_other_user")
    }
    expect(await ownerIds(claims.sub)).toEqual(
      mode === "same_email" ? [userId] : otherOwnerId ? [otherOwnerId] : [],
    )

    if (mode !== "expired" && mode !== "tampered_cookie") {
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
    expectError(await callback(request, await start(request, first)), "account_not_linked")
    expectError(await callback(other, await start(other, second)), "account_not_linked")

    const results = await Promise.all([otp(request, first.email), otp(other, second.email)])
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
  expectError(await callback(request, await start(request, { ...claims, email_verified: true })),
    "account_not_linked")
  expect(await currentUser(request)).toBeNull()
  expect(await ownerIds(claims.sub)).toEqual([])
  const { userId } = await otp(request, claims.email)
  expect(await ownerIds(claims.sub)).toEqual([userId])
})

test("explicit linking rejects a subject already owned by a different user", async ({ request }) => {
  const claims = identity("owned")
  await callback(request, await start(request, { ...claims, email_verified: true }))
  const owner = await currentUser(request)
  const other = identity("explicit-other")
  const { userId } = await otp(request, other.email)
  const redirect = await start(request, { sub: claims.sub, email: other.email }, undefined, "link-social")
  expectError(await callback(request, redirect), "already_linked_other_user")
  expect(await currentUser(request)).toMatchObject({ id: userId })
  expect(await ownerIds(claims.sub)).toEqual([owner.id])
})

for (const sameOwner of [false, true]) {
  test(`a concurrent explicit link handles ${sameOwner ? "the same owner" : "another owner"}`, async ({ request }) => {
    const claims = identity("explicit-race")
    const { userId } = await otp(request, claims.email)
    const redirect = await start(request, { ...claims, email_verified: true }, undefined, "link-social")
    const winnerId = sameOwner ? userId : randomUUID()
    if (!sameOwner) {
      await pool.query(
        'INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, $2, $3, true)',
        [winnerId, "Fixture winner", identity("race-owner").email],
      )
    }
    const locker = await pool.connect()
    await locker.query("BEGIN")
    let pending: ReturnType<typeof callback> | undefined
    try {
      await locker.query('LOCK TABLE "account" IN SHARE ROW EXCLUSIVE MODE')
      pending = callback(request, redirect)
      await expect.poll(async () => {
        const locks = await pool.query(
          "SELECT pid FROM pg_locks WHERE relation = 'account'::regclass AND mode = 'RowExclusiveLock' AND NOT granted",
        )
        return locks.rowCount
      }, { timeout: 5_000 }).toBe(1)
      const accountId = `claude:${createHash("sha256").update(claims.sub).digest("hex")}`
      await locker.query(
        'INSERT INTO "account" (id, "providerId", "accountId", "userId", "updatedAt") VALUES ($1, $2, $3, $4, now())',
        [accountId, CLAUDE_PROVIDER_ID, claims.sub, winnerId],
      )
      await locker.query("COMMIT")
      const destination = await pending
      if (sameOwner) expect(destination.href).toBe(origin + successPath)
      else expectError(destination, "already_linked_other_user")
      expect(await ownerIds(claims.sub)).toEqual([winnerId])
    } finally {
      await locker.query("ROLLBACK")
      locker.release()
      await pending?.catch(() => undefined)
    }
  })
}

test("a failed profile lookup redirects with provider_error", async ({ request }) => {
  const claims = { ...identity("lookup-failure"), email_verified: true as const }
  const redirect = await start(request, claims)
  const locker = await pool.connect()
  await locker.query("BEGIN")
  let pending: ReturnType<typeof callback> | undefined
  try {
    await locker.query('LOCK TABLE "account" IN ACCESS EXCLUSIVE MODE')
    pending = callback(request, redirect)
    await expect.poll(async () => {
      const canceled = await pool.query<{ canceled: boolean }>(
        "SELECT pg_cancel_backend(pid) AS canceled FROM pg_locks " +
        "WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database()) " +
        "AND relation = 'account'::regclass AND mode = 'AccessShareLock' AND NOT granted",
      )
      return canceled.rows.some(({ canceled }) => canceled)
    }, { timeout: 5_000 }).toBe(true)
    expectError(await pending, "provider_error")
  } finally {
    await locker.query("ROLLBACK")
    locker.release()
    await pending?.catch(() => undefined)
  }
  expect(await currentUser(request)).toBeNull()
  expect(await ownerIds(claims.sub)).toEqual([])
})

test("explicit linking with a matching unverified claim finishes after OTP for the selected user", async ({ request }) => {
  const claims = identity("explicit-otp")
  const { userId } = await otp(request, claims.email)
  const redirect = await start(request, claims, undefined, "link-social")
  expectError(await callback(request, redirect), "account_not_linked")
  expect(await ownerIds(claims.sub)).toEqual([])
  const storage = await request.storageState()
  const cookie = storage.cookies.find(({ name }) => name.endsWith(".claude_otp_intent"))
  expect(cookie?.httpOnly).toBe(true)
  const intentId = decodeURIComponent(cookie?.value.split(".")[0] ?? "")
  const { rows } = await pool.query<{ value: string }>('SELECT value FROM "verification" WHERE id = $1', [intentId])
  expect(JSON.parse(rows[0].value)).toMatchObject({ ...claims, userId })

  expect((await otp(request, claims.email)).userId).toBe(userId)
  expect(await ownerIds(claims.sub)).toEqual([userId])
})

test("a new unverified email stays anonymous until OTP and then keeps its Claude link", async ({ request }) => {
  const claims = identity("new-unverified")
  expectError(await callback(request, await start(request, claims)), "account_not_linked")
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

  const clientRedirect = "http://127.0.0.1:39101/callback"
  const registration = await post(request, "oauth2/register", {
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
    code_challenge: challenge,
    code_challenge_method: "S256",
  })
  const authorization = await request.get(`/api/auth/oauth2/authorize?${params}`, { maxRedirects: 0 })
  expect(authorization.status()).toBe(302)
  const login = new URL(authorization.headers().location, origin)
  expect(login.origin).toBe(origin)
  expect(login.pathname).toBe("/sign-in")
  expect(login.searchParams.has("code")).toBe(false)

  const { userId } = await otp(request, claims.email)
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
]) {
  test(`OIDC failure ${mode} returns ${reason}`, async ({ request }) => {
    const claims = identity(mode)
    expectError(await callback(request, await start(request, claims, mode)), reason)
    expect(await currentUser(request)).toBeNull()
    expect(await ownerIds(claims.sub)).toEqual([])
  })
}

test("a callback without recoverable state stays on the app", async ({ request }) => {
  const url = await callback(request,
    "/api/auth/callback/claude?state=not-found&code=bogus&errorCallbackURL=https://example.invalid",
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

test("Claude rejects ID tokens submitted to both generic endpoints", async ({ request }) => {
  for (const path of ["sign-in/social", "link-social"]) {
    const response = await post(request, path, {
      provider: CLAUDE_PROVIDER_ID,
      idToken: { token: "client-supplied" },
    })
    expect(response.status()).toBe(400)
    expect((await response.json()).code).toBe("CLAUDE_CODE_FLOW_REQUIRED")
  }
})
