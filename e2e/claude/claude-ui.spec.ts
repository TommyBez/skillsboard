import { createHash, randomBytes, randomUUID } from "node:crypto"
import { expect, test, type Locator, type Page } from "@playwright/test"
import { makeSignature } from "better-auth/crypto"
import { decodeJwt } from "jose"
import { Pool } from "pg"

import { CLAUDE_OTP_ATTEMPT_HEADER, CLAUDE_PROVIDER_ID } from "../../lib/claude-auth/contract"
import { claudeAuthErrorMessages, claudeOtpLinkErrorMessage } from "../../lib/claude-auth/messages"
import { codeSent, followSwitchLink, pageSwitches, queryEntries, requestCode, sharedNames } from "../signed-query"

/**
 * The browser half of Claude sign-in: click, fixture provider, return. The
 * fixture answers by itself, so `answerAs` decides who the person is there by
 * adding the login hint it reads to the authorization request.
 */

const fixture = `http://127.0.0.1:${process.env.CLAUDE_OIDC_FIXTURE_PORT ?? "3417"}`
const databaseURL = process.env.DATABASE_URL
if (!databaseURL || !["localhost", "127.0.0.1"].includes(new URL(databaseURL).hostname)) {
  throw new Error("Claude UI tests require a disposable local PostgreSQL database")
}
const pool = new Pool({ connectionString: databaseURL })
test.afterAll(() => pool.end())

// `next start` rate limits by client address, and every test is another person.
test.beforeEach(({ context }) =>
  context.setExtraHTTPHeaders({ "x-forwarded-for": `10.${[...randomBytes(3)].join(".")}` }),
)

interface Claims {
  sub: string
  email: string
  email_verified?: true
}

function identity(prefix: string): Claims {
  const sub = `${prefix}-${randomUUID()}`
  return { sub, email: `${sub}@skillsboard.invalid` }
}

/** Only an email Claude says is verified signs a new person in without a code. */
const verifiedIdentity = (prefix: string): Claims => ({ ...identity(prefix), email_verified: true })

async function answerAs(page: Page, claims: Claims, mode?: string) {
  await page.unroute(`${fixture}/authorize?*`)
  await page.route(`${fixture}/authorize?*`, (route) => {
    const url = new URL(route.request().url())
    url.searchParams.set("login_hint", JSON.stringify({ claims, mode }))
    return route.continue({ url: url.href })
  })
}

async function createUser(email: string) {
  const id = randomUUID()
  await pool.query(
    'INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, $2, $3, true)',
    [id, "Claude UI fixture", email],
  )
  return id
}

async function claudeOwners(sub: string) {
  const { rows } = await pool.query<{ userId: string }>(
    'SELECT "userId" FROM "account" WHERE "providerId" = $1 AND "accountId" = $2',
    [CLAUDE_PROVIDER_ID, sub],
  )
  return rows.map(({ userId }) => userId)
}

const claudeButton = (page: Page) => page.getByRole("button", { name: /^Sign (in|up) with Claude$/ })
const errorAlert = (page: Page) => page.locator("form").getByRole("alert")
function expectClaudeError(url: string, reason: string, param = "claude_error") {
  const destination = new URL(url)
  const [token, ...duplicates] = destination.searchParams.getAll(param)
  expect(duplicates).toHaveLength(0)
  if (!token) throw new Error("Missing Claude entry result")
  expect(decodeJwt(token).error).toBe(reason)
  destination.searchParams.delete(param)
  return destination
}

async function finishWithOtp(page: Page) {
  const name = page.getByLabel("Your name")
  if (await name.isVisible()) await name.fill("Claude UI fixture")
  await page.getByRole("button", { name: "Continue", exact: true }).click()
  await page.getByLabel("One-time code").fill("123456")
  await page.getByRole("button", { name: /^Verify/ }).click()
}

/** Leaves the pending Claude connection unreadable, as a failing database would. */
async function breakPendingLink(sub: string) {
  const { rowCount } = await pool.query(
    "UPDATE \"verification\" SET value = '{}' WHERE id LIKE 'claude-otp:%' AND value::jsonb->>'sub' = $1",
    [sub],
  )
  expect(rowCount).toBe(1)
}

async function expirePendingLink(sub: string) {
  const { rowCount } = await pool.query(
    "UPDATE \"verification\" SET \"expiresAt\" = now() - interval '1 minute' WHERE id LIKE 'claude-otp:%' AND value::jsonb->>'sub' = $1",
    [sub],
  )
  expect(rowCount).toBe(1)
}

/** Gives the Claude account to another person while the code is on its way. */
async function connectToSomeoneElse(sub: string) {
  const otherId = await createUser(identity("ui-other").email)
  const accountId = `${CLAUDE_PROVIDER_ID}:${createHash("sha256").update(sub).digest("hex")}`
  await pool.query(
    'INSERT INTO "account" (id, "accountId", "providerId", "userId", "updatedAt") VALUES ($1, $2, $3, $4, now())',
    [accountId, sub, CLAUDE_PROVIDER_ID, otherId],
  )
}

/** Registers an MCP client and opens its authorization request, which lands on /sign-in. */
async function openMcpRequest(page: Page, extension: string[][] = []) {
  const redirectUri = "http://127.0.0.1:8977/callback"
  const registration = await page.request.post("/api/auth/oauth2/register", {
    data: {
      client_name: "Claude UI MCP client",
      application_type: "native",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: "openid skills:read",
    },
  })
  expect(registration.ok(), await registration.text()).toBe(true)
  const { client_id: clientId } = await registration.json()
  const request = {
    client_id: clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: "openid skills:read",
    state: "mcp-state",
    code_challenge: createHash("sha256").update("v".repeat(64)).digest("base64url"),
    code_challenge_method: "S256",
  }
  const query = new URLSearchParams([...Object.entries(request), ...extension])
  await page.goto(`/api/auth/oauth2/authorize?${query}`)
  await expect(page).toHaveURL(/\/sign-in\?.*sig=/)
  return clientId
}

async function expectConsent(page: Page, clientId: string) {
  await expect(page).toHaveURL(/\/consent\?/)
  const query = new URL(page.url()).searchParams
  expect(query.get("client_id")).toBe(clientId)
  expect(query.get("state")).toBe("mcp-state")
  expect(query.has("claude_error")).toBe(false)
  await expect(page.getByText("Claude UI MCP client")).toBeVisible()
}

async function expectButtonLook(button: Locator, colors: { background: string; text: string; border: string }) {
  await expect(button).toHaveCSS("background-color", colors.background)
  await expect(button).toHaveCSS("color", colors.text)
  await expect(button).toHaveCSS("border-top-color", colors.border)
  await expect(button).toHaveCSS("border-top-left-radius", /^8(\.0+\d)?px$/)
  await expect(button).toHaveCSS("font-size", "14px")
  expect((await button.boundingBox())?.height).toBeCloseTo(40, 1)
}

for (const { path, label, description } of [
  {
    path: "/sign-in",
    label: "Sign in with Claude",
    description: "Sign in with Claude or with a one-time email code to open your team’s shared skill library.",
  },
  {
    path: "/sign-up",
    label: "Sign up with Claude",
    description:
      "Sign up with Claude or enter your email for a one-time code, then start the free library your team can use across agent setups.",
  },
]) {
  test(`${path} offers Claude above the OTP form`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 })
    await page.emulateMedia({ colorScheme: "light" })
    await page.goto(path)
    const button = page.getByRole("button", { name: label, exact: true })
    const otp = page.getByRole("button", { name: "Continue", exact: true })
    await expect(page.getByText(description, { exact: true })).toBeVisible()
    await expectButtonLook(button, {
      background: "rgb(255, 255, 255)", text: "rgb(20, 20, 19)", border: "rgb(135, 134, 127)",
    })
    await expect(button.locator("svg")).toHaveCount(1)
    await expect(button.locator("svg")).toHaveAttribute("aria-hidden", "true")
    await expect(button.locator("path")).toHaveCSS("fill", "rgb(217, 119, 87)")

    const [claudeBox, separatorBox, otpBox] = await Promise.all([
      button.boundingBox(), page.getByText("or", { exact: true }).boundingBox(), otp.boundingBox(),
    ])
    if (!claudeBox || !separatorBox || !otpBox) throw new Error("Missing sign-in control")
    expect(claudeBox.y).toBeLessThan(separatorBox.y)
    expect(separatorBox.y).toBeLessThan(otpBox.y)
    expect(claudeBox.width).toBeCloseTo(otpBox.width, 1)
    await expect(otp).toBeInViewport({ ratio: 1 })

    for (const text of [
      "By continuing with Claude, you agree to the Terms and acknowledge the Privacy Policy.",
      "By continuing, you agree to the Terms and acknowledge the Privacy Policy.",
    ]) {
      const notice = page.getByText(text, { exact: true })
      await expect(notice.getByRole("link", { name: "Terms" })).toHaveAttribute("href", "/terms")
      await expect(notice.getByRole("link", { name: "Privacy Policy" })).toHaveAttribute("href", "/privacy")
    }

    await page.emulateMedia({ colorScheme: "dark" })
    await page.reload()
    await expectButtonLook(button, {
      background: "rgb(20, 20, 19)", text: "rgb(250, 249, 245)", border: "rgb(115, 114, 108)",
    })
  })
}

for (const path of ["/sign-in", "/sign-up"]) {
  for (const { error, mode } of [
    { error: "account_not_linked", mode: undefined },
    { error: "access_denied", mode: "access_denied" },
  ] as const) {
    test(`${path} keeps the OTP button above the fold at 1280×720 with the ${error} error`, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 720 })
      await answerAs(page, identity("ui-fold"), mode)
      await page.goto(path)
      await claudeButton(page).click()
      await expect(errorAlert(page)).toHaveText(claudeAuthErrorMessages[error])
      expect(new URL(page.url()).pathname).toBe(path)

      await expect(errorAlert(page)).toBeInViewport({ ratio: 1 })
      await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeInViewport({ ratio: 1 })
      expect(await page.evaluate(() => window.scrollY)).toBe(0)
    })
  }
}

test("a new person from /sign-up goes to onboarding", async ({ page }) => {
  const claims = verifiedIdentity("ui-new")
  await answerAs(page, claims)
  await page.goto("/sign-up")
  await claudeButton(page).click()
  await expect(page).toHaveURL(/\/onboarding$/)
  expect(await claudeOwners(claims.sub)).toHaveLength(1)
})

test("/sign-in keeps returnTo through a failure and the retry", async ({ page }) => {
  const claims = verifiedIdentity("ui-return")
  const userId = await createUser(claims.email)
  const signIn = "/sign-in?returnTo=%2Fprivacy%3Fview%3Da%252Cb"
  await page.goto(signIn)

  await answerAs(page, claims, "access_denied")
  await claudeButton(page).click()
  await expect(errorAlert(page)).toHaveText(claudeAuthErrorMessages.access_denied)
  expect(expectClaudeError(page.url(), "access_denied").href).toBe(new URL(signIn, page.url()).href)

  await answerAs(page, claims, "token_error")
  await claudeButton(page).click()
  await expect(errorAlert(page)).toHaveText(claudeAuthErrorMessages.provider_error)
  expect(expectClaudeError(page.url(), "provider_error").href).toBe(new URL(signIn, page.url()).href)

  await answerAs(page, claims)
  await claudeButton(page).click()
  await expect(page).toHaveURL(/\/privacy\?view=a%2Cb$/)
  expect(await claudeOwners(claims.sub)).toEqual([userId])
})

test("an invitation survives a failure and the retry", async ({ page }) => {
  const claims = verifiedIdentity("ui-invite")
  const invitation = `/invite/${randomUUID()}`
  await page.goto(invitation)
  await expect(page).toHaveURL(/\/sign-up\?returnTo=/)

  await answerAs(page, claims, "access_denied")
  await claudeButton(page).click()
  await expect(errorAlert(page)).toHaveText(claudeAuthErrorMessages.access_denied)

  await answerAs(page, claims)
  await claudeButton(page).click()
  await expect(page).toHaveURL(new RegExp(`${invitation}$`))
})

test("an MCP request survives a failure and reaches consent", async ({ page }) => {
  const claims = verifiedIdentity("ui-mcp")
  const clientId = await openMcpRequest(page)

  await answerAs(page, claims, "access_denied")
  await claudeButton(page).click()
  await expect(errorAlert(page)).toHaveText(claudeAuthErrorMessages.access_denied)

  // Switching pages keeps the request and drops the error.
  await page.getByRole("link", { name: "Create an account" }).click()
  await expect(page).toHaveURL(/\/sign-up\?/)
  expect(new URL(page.url()).searchParams.get("client_id")).toBe(clientId)
  await expect(errorAlert(page)).toHaveCount(0)

  await answerAs(page, claims)
  await claudeButton(page).click()
  await expectConsent(page, clientId)
})

for (const name of sharedNames) {
  for (const [first, ...rest] of pageSwitches) {
    test(`a signed ${name} survives ${[first, ...rest].join(" → ")}`, async ({ page }) => {
      await openMcpRequest(page, [[name, "extension-value"]])
      const signed = page.url()
      if (first !== "sign-in") await page.goto(`/${first}${new URL(signed).search}`)
      for (const next of rest) await followSwitchLink(page, next)
      expect(await requestCode(page, identity("ui-signed").email)).toBe(codeSent)
      expect(queryEntries(page.url())).toEqual(queryEntries(signed))
    })
  }
}

for (const name of ["error", "claude_error"] as const) {
  test(`a signed ${name} and Claude's own code never stand in for each other`, async ({ page }) => {
    const claims = verifiedIdentity("ui-signed-failure")
    // Also one of Claude's codes, so the page has to know whose it is.
    const clientId = await openMcpRequest(page, [[name, "provider_error"]])
    const signed = page.url()
    const claudeParam = name === "claude_error" ? "claude_error_" : "claude_error"
    await expect(claudeButton(page)).toBeEnabled()
    await expect(errorAlert(page)).toHaveCount(0)

    // The second failure is a retry from a page that already has Claude's code.
    for (const [mode, code] of [["access_denied", "access_denied"], ["token_error", "provider_error"]] as const) {
      await answerAs(page, claims, mode)
      await claudeButton(page).click()
      await expect(errorAlert(page)).toHaveText(claudeAuthErrorMessages[code])
      expect(queryEntries(expectClaudeError(page.url(), code, claudeParam).href)).toEqual(queryEntries(signed))
    }
    expect(await requestCode(page, claims.email)).toBe(codeSent)
    await page.reload()

    // Claude's code stays on the page it was for; the client's request moves on whole.
    await followSwitchLink(page, "sign-up")
    await expect(errorAlert(page)).toHaveCount(0)
    expect(queryEntries(page.url())).toEqual(queryEntries(signed))

    await answerAs(page, claims)
    await claudeButton(page).click()
    await expect(page).toHaveURL(/\/consent\?/)
    const consent = new URL(page.url()).searchParams
    expect(consent.get("client_id")).toBe(clientId)
    expect(consent.getAll(name)).toEqual(["provider_error"])
    expect(consent.getAll("ba_param")).toContain(name)
    expect([...consent.keys()].filter((key) => key.startsWith("claude_error") && key !== name)).toEqual([])
  })
}

test("repeated signed errors survive a callback that lost its state cookie", async ({ page }) => {
  await openMcpRequest(page, [["error", "first"], ["error", "state_mismatch"], ["error", "last"]])
  const signed = page.url()
  expect(new URL(signed).searchParams.getAll("error")).toHaveLength(3)

  await page.route(`${fixture}/authorize?*`, async (route) => {
    await page.context().clearCookies()
    await route.continue()
  })
  await claudeButton(page).click()
  await expect(errorAlert(page)).toHaveText(claudeAuthErrorMessages.invalid_callback)
  expect(queryEntries(expectClaudeError(page.url(), "invalid_callback").href)).toEqual(queryEntries(signed))
  expect(await requestCode(page, identity("ui-signed-repeated").email)).toBe(codeSent)
})

for (const state of ["altered", "expired"] as const) {
  test(`an ${state} OAuth query leaves the Claude retry and OTP fallback usable`, async ({ page }) => {
    const claims = identity("ui-invalid-oauth")
    const userId = await createUser(claims.email)
    await openMcpRequest(page)
    await answerAs(page, claims)
    await claudeButton(page).click()
    await expect(errorAlert(page)).toHaveText(claudeAuthErrorMessages.account_not_linked)

    const oauth = expectClaudeError(page.url(), "account_not_linked").searchParams
    if (state === "altered") {
      oauth.append("ba_param", "claude_error")
    } else {
      const secret = process.env.BETTER_AUTH_SECRET
      if (!secret) throw new Error("Missing fixture auth secret")
      oauth.delete("sig")
      oauth.set("exp", "1")
      oauth.sort()
      oauth.set("sig", await makeSignature(oauth.toString(), secret))
    }

    async function openInvalidQuery() {
      const token = new URL(page.url()).searchParams.get("claude_error")
      if (!token) throw new Error("Missing Claude entry result")
      const query = new URLSearchParams(oauth)
      query.set("claude_error", token)
      query.set("returnTo", "/terms")
      await page.goto(`/sign-in?${query}`)
      await expect(errorAlert(page)).toHaveText(claudeAuthErrorMessages.account_not_linked)
      await expect(page.getByLabel("Email")).toHaveValue(claims.email)
    }

    await openInvalidQuery()
    const [retry] = await Promise.all([
      page.waitForResponse(/\/api\/auth\/sign-in\/social$/),
      claudeButton(page).click(),
    ])
    expect(retry.status()).toBe(200)
    await expect(page).toHaveURL(/\/sign-in\?returnTo=%2Fterms&claude_error=/)
    await openInvalidQuery()
    await finishWithOtp(page)
    await expect(page).toHaveURL(/\/terms$/)
    expect(await claudeOwners(claims.sub)).toEqual([userId])
  })
}

test("switching from sign-up to sign-in retains the Claude attempt alongside signed OAuth parameters", async ({ page }) => {
  const claims = identity("ui-switch-attempt")
  const userId = await createUser(claims.email)
  const clientId = await openMcpRequest(page, [["claude_error", "client-extension"]])
  await followSwitchLink(page, "sign-up")
  await answerAs(page, claims)
  await claudeButton(page).click()
  await expect(errorAlert(page)).toHaveText(claudeAuthErrorMessages.account_not_linked)
  const callbackURL = page.url()
  const token = new URL(callbackURL).searchParams.get("claude_error_")
  if (!token) throw new Error("Missing Claude entry result")

  await followSwitchLink(page, "sign-in")
  expect(queryEntries(page.url())).toEqual(queryEntries(callbackURL))
  await expect(page.getByLabel("Email")).toHaveValue(claims.email)
  const [verification] = await Promise.all([
    page.waitForRequest(/\/api\/auth\/sign-in\/email-otp$/),
    finishWithOtp(page),
  ])
  expect(verification.headers()[CLAUDE_OTP_ATTEMPT_HEADER]).toBe(decodeJwt(token).attemptId)
  await expect(page).toHaveURL(/\/consent\?/)
  const consent = new URL(page.url()).searchParams
  expect(consent.get("client_id")).toBe(clientId)
  expect(consent.get("claude_error")).toBe("client-extension")
  expect(consent.has("claude_error_")).toBe(false)
  expect(await claudeOwners(claims.sub)).toEqual([userId])
})

test("a failure sent to /sign-up/ still shows its message", async ({ page, baseURL }) => {
  const response = await page.request.post("/api/auth/sign-in/social", {
    headers: { origin: baseURL ?? "" },
    data: { provider: CLAUDE_PROVIDER_ID, callbackURL: "/terms", errorCallbackURL: "/sign-up/?returnTo=%2Fterms" },
  })
  const { url } = await response.json()
  await answerAs(page, identity("ui-slash"), "access_denied")
  await page.goto(url)
  await expect(page).toHaveURL(/\/sign-up\?/)
  await expect(errorAlert(page)).toHaveText(claudeAuthErrorMessages.access_denied)
})

for (const destination of ["returnTo", "invitation", "MCP"] as const) {
  test(`the OTP fallback prefills the email, links Claude and keeps the ${destination} request`, async ({ page }) => {
    const claims = identity("ui-fallback")
    const userId = await createUser(claims.email)
    const path = destination === "invitation" ? `/invite/${randomUUID()}` : "/terms"
    let clientId = ""
    if (destination === "MCP") clientId = await openMcpRequest(page)
    else await page.goto(`/sign-in?returnTo=${encodeURIComponent(path)}`)

    await answerAs(page, claims)
    await claudeButton(page).click()
    await expect(errorAlert(page)).toHaveText(claudeAuthErrorMessages.account_not_linked)
    await expect(page.getByLabel("Email")).toHaveValue(claims.email)
    expect(page.url()).not.toContain(claims.sub)

    await finishWithOtp(page)
    if (destination === "MCP") await expectConsent(page, clientId)
    else await expect(page).toHaveURL(new RegExp(`${path}$`))
    expect(await claudeOwners(claims.sub)).toEqual([userId])
  })
}

test("two tabs confirming the same email keep their Claude attempts separate", async ({ page, context }) => {
  const first = identity("ui-first-attempt")
  const second = { ...identity("ui-second-attempt"), email: first.email }
  const userId = await createUser(first.email)

  await answerAs(page, first)
  await page.goto("/sign-in?returnTo=%2Fterms")
  await claudeButton(page).click()
  await expect(page.getByLabel("Email")).toHaveValue(first.email)
  await page.getByRole("button", { name: "Continue", exact: true }).click()
  await expect(page.getByLabel("One-time code")).toBeVisible()

  const other = await context.newPage()
  await answerAs(other, second)
  await other.goto("/sign-in?returnTo=%2Fterms")
  await claudeButton(other).click()
  await expect(other.getByLabel("Email")).toHaveValue(second.email)

  await page.getByLabel("One-time code").fill("123456")
  await page.getByRole("button", { name: /^Verify/ }).click()
  await expect(page).toHaveURL(/\/terms$/)
  expect(await claudeOwners(first.sub)).toEqual([userId])
  expect(await claudeOwners(second.sub)).toEqual([])
})

for (const destination of ["onboarding", "invitation", "MCP"] as const) {
  test(`a new person with an unverified email confirms it from /sign-up and keeps the ${destination} step`, async ({ page }) => {
    const claims = identity("ui-unverified")
    const path = destination === "invitation" ? `/invite/${randomUUID()}` : "/onboarding"
    let clientId = ""
    if (destination === "MCP") {
      clientId = await openMcpRequest(page)
      await page.getByRole("link", { name: "Create an account" }).click()
    } else {
      await page.goto(destination === "invitation" ? path : "/sign-up")
    }
    await expect(page).toHaveURL(/\/sign-up/)

    await answerAs(page, claims)
    await claudeButton(page).click()
    await expect(errorAlert(page)).toHaveText(claudeAuthErrorMessages.account_not_linked)
    expect(new URL(page.url()).pathname).toBe("/sign-up")
    await expect(page.getByLabel("Email")).toHaveValue(claims.email)
    expect(await claudeOwners(claims.sub)).toEqual([])

    await finishWithOtp(page)
    if (destination === "MCP") await expectConsent(page, clientId)
    else await expect(page).toHaveURL(new RegExp(`${path}$`))
    const { rows } = await pool.query<{ id: string }>('SELECT id FROM "user" WHERE email = $1', [claims.email])
    expect(rows).toHaveLength(1)
    expect(await claudeOwners(claims.sub)).toEqual([rows[0].id])
  })
}

for (const { outcome, interfere, message } of [
  {
    outcome: "someone else connected the Claude account first",
    interfere: connectToSomeoneElse,
    message: claudeAuthErrorMessages.already_linked_other_user,
  },
  {
    outcome: "the code worked but Claude could not be connected",
    interfere: breakPendingLink,
    message: claudeOtpLinkErrorMessage("provider_error") ?? "",
  },
  {
    outcome: "the pending connection expired",
    interfere: expirePendingLink,
    message: claudeOtpLinkErrorMessage("intent_unavailable") ?? "",
  },
]) {
  for (const destination of ["returnTo", "MCP"] as const) {
    test(`the fallback says when ${outcome}, then resumes the ${destination} request`, async ({ page }) => {
      const claims = identity("ui-link-failure")
      await createUser(claims.email)
      await answerAs(page, claims)
      let clientId = ""
      if (destination === "MCP") clientId = await openMcpRequest(page)
      else await page.goto("/sign-in?returnTo=%2Fterms")
      await claudeButton(page).click()
      await expect(errorAlert(page)).toHaveText(claudeAuthErrorMessages.account_not_linked)

      await interfere(claims.sub)
      await finishWithOtp(page)
      await expect(page.getByText(message)).toBeVisible()
      await expect(page.getByText(claims.email)).toBeVisible()
      await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeFocused()
      expect(new URL(page.url()).pathname).toBe("/sign-in")

      await page.keyboard.press("Enter")
      if (destination === "MCP") await expectConsent(page, clientId)
      else await expect(page).toHaveURL(/\/terms$/)
    })
  }
}

test("the email form survives a failed prefill read", async ({ page }) => {
  const claims = identity("ui-prefill")
  await createUser(claims.email)
  await answerAs(page, claims)
  await page.goto("/sign-in?returnTo=%2Fterms")
  await claudeButton(page).click()
  await expect(page.getByLabel("Email")).toHaveValue(claims.email)

  await breakPendingLink(claims.sub)
  await page.reload()
  await expect(errorAlert(page)).toHaveText(claudeAuthErrorMessages.account_not_linked)
  await expect(page.getByLabel("Email")).toHaveValue("")
  await page.getByLabel("Email").fill(claims.email)
  await page.getByRole("button", { name: "Continue", exact: true }).click()
  await expect(page.getByLabel("One-time code")).toBeVisible()
})

test("the browser's own submit never puts the email in the URL", async ({ page }) => {
  const claims = identity("ui-native")
  await createUser(claims.email)
  await answerAs(page, claims)
  await page.goto("/sign-in")
  await claudeButton(page).click()
  await expect(page.getByLabel("Email")).toHaveValue(claims.email)

  // The same page with its scripts still on the way.
  await page.route("**/_next/static/**/*.js*", (route) => route.abort())
  await page.reload()
  const email = page.getByLabel("Email")
  await expect(email).toHaveValue(claims.email)
  await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeDisabled()
  await expect(claudeButton(page)).toBeDisabled()

  const navigations: string[] = []
  page.on("request", (request) => {
    if (request.isNavigationRequest()) navigations.push(`${request.method()} ${request.url()}`)
  })
  await email.press("Enter")

  // `submit()` ignores the disabled button, so it shows where a native submit would go.
  const address = page.url()
  await Promise.all([
    page.waitForEvent("load"),
    email.evaluate((input: HTMLInputElement) => input.form?.submit()),
  ])
  expect(navigations).toEqual([`POST ${address}`])
  expect(page.url()).toBe(address)
})

for (const method of ["Claude", "OTP"] as const) {
  test(`${method} sign-in works when the browser refuses to store anything`, async ({ page }) => {
    await page.addInitScript(() => {
      Storage.prototype.setItem = () => {
        throw new DOMException("Full", "QuotaExceededError")
      }
    })
    const claims = verifiedIdentity("ui-storage")
    await createUser(claims.email)
    await answerAs(page, claims)
    await page.goto("/sign-in?returnTo=%2Fterms")
    if (method === "Claude") {
      await claudeButton(page).click()
    } else {
      await page.getByLabel("Email").fill(claims.email)
      await finishWithOtp(page)
    }
    await expect(page).toHaveURL(/\/terms$/)
  })
}

test("an unsigned Claude error is ignored", async ({ page }) => {
  await page.goto("/sign-in?claude_error=already_linked_other_user")
  await expect(claudeButton(page)).toBeEnabled()
  await expect(errorAlert(page)).toHaveCount(0)
})

test("the button waits once, then leaves OTP usable when the request fails", async ({ page }) => {
  let requests = 0
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route("**/api/auth/sign-in/social", async (route) => {
    requests += 1
    await held
    await route.abort()
  })
  await page.goto("/sign-in")
  const button = claudeButton(page)
  await button.dblclick()
  await expect(button).toBeDisabled()
  await expect(button).toHaveAttribute("aria-busy", "true")
  await expect(button.locator("svg")).toHaveCount(1)
  release()
  await expect(errorAlert(page)).toHaveText(claudeAuthErrorMessages.provider_error)
  expect(requests).toBe(1)
  await expect(button).toBeEnabled()
  await page.getByLabel("Email").fill(identity("ui-otp").email)
  await page.getByRole("button", { name: "Continue", exact: true }).click()
  await expect(page.getByLabel("One-time code")).toBeVisible()
})

/** Records every page as Session Replay does: posthog-js's own recorder with its default masking. */
async function recordReplay(page: Page) {
  const events: string[] = []
  await page.exposeFunction("saveReplayEvent", (event: string) => events.push(event))
  await page.addInitScript({ path: "node_modules/posthog-js/dist/posthog-recorder.js" })
  await page.addInitScript(() => {
    const { __PosthogExtensions__, saveReplayEvent } = window as unknown as {
      __PosthogExtensions__: { rrweb: { record: (options: object) => void } }
      saveReplayEvent: (event: string) => void
    }
    __PosthogExtensions__.rrweb.record({
      blockClass: "ph-no-capture",
      maskTextClass: "ph-mask",
      maskAllInputs: true,
      emit: (event: unknown) => saveReplayEvent(JSON.stringify(event)),
    })
  })
  return events
}

test("Session Replay records the sign-in pages without any email", async ({ page }) => {
  const claims = identity("ui-replay")
  const inviter = identity("ui-inviter")
  const inviterId = await createUser(inviter.email)
  await createUser(claims.email)
  const organizationId = randomUUID()
  const invitationId = randomUUID()
  await pool.query('INSERT INTO "organization" (id, name, slug, "createdAt") VALUES ($1, $2, $1, now())', [
    organizationId,
    "Replay team",
  ])
  await pool.query(
    'INSERT INTO "member" (id, "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $3, \'owner\', now())',
    [randomUUID(), organizationId, inviterId],
  )
  await pool.query(
    'INSERT INTO "invitation" (id, "organizationId", email, role, "expiresAt", "inviterId") VALUES ($1, $2, $3, \'member\', now() + interval \'1 day\', $4)',
    [invitationId, organizationId, claims.email, inviterId],
  )

  const replay = await recordReplay(page)
  /** The page shows the email, and the recording has the words around it but not the email. */
  const expectPrivate = async (words: string, ...emails: string[]) => {
    for (const email of emails) await expect(page.getByText(email).filter({ visible: true })).toBeVisible()
    await expect.poll(() => replay.some((event) => event.includes(words))).toBe(true)
    for (const email of [claims.email, inviter.email]) {
      expect(replay.filter((event) => event.includes(email)), words).toEqual([])
    }
    replay.length = 0
  }

  await answerAs(page, claims)
  const clientId = await openMcpRequest(page)
  await claudeButton(page).click()
  await expect(page.getByLabel("Email")).toHaveValue(claims.email)
  await expirePendingLink(claims.sub)
  await page.getByRole("button", { name: "Continue", exact: true }).click()
  await expectPrivate("-digit code for", claims.email)

  await page.getByLabel("One-time code").fill("123456")
  await page.getByRole("button", { name: /^Verify/ }).click()
  await expectPrivate("You’re signed in as", claims.email)

  await page.getByRole("button", { name: "Continue", exact: true }).click()
  await expectConsent(page, clientId)
  await expectPrivate("You are signed in as", claims.email)

  await page.goto(`/sign-in?returnTo=${encodeURIComponent(`/invite/${invitationId}`)}`)
  await expectPrivate("You’re signed in as", claims.email)

  await page.getByRole("button", { name: "Continue to invitation" }).click()
  await expectPrivate(" to join as ", inviter.email, claims.email)
})
