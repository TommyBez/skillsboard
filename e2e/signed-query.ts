import { expect, type Page } from "@playwright/test"

/**
 * Better Auth signs every parameter of an authorization request, including ones
 * it does not know. An MCP client may therefore sign names this app also uses.
 */
export const sharedNames = ["error", "claude_error", "returnTo"] as const

export const pageSwitches = [
  ["sign-in", "sign-up"],
  ["sign-in", "sign-up", "sign-in"],
  ["sign-up", "sign-in"],
] as const

type AuthPage = (typeof pageSwitches)[number][number]

/** The order of the parameters is not part of the signature. */
export const queryEntries = (url: string) =>
  [...new URL(url).searchParams].map(([key, value]) => `${key}=${value}`).sort()

export async function followSwitchLink(page: Page, to: AuthPage) {
  await page.getByRole("link", { name: to === "sign-up" ? "Create an account" : "Sign in", exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/${to}\\?`))
  // The router swaps the page after the URL.
  await expect(page.getByTestId(`${to}-content`)).toBeVisible()
}

/** Asks for a code as a visitor would, and returns the answer. */
export async function requestCode(page: Page, email: string) {
  const name = page.getByLabel("Your name")
  if (await name.isVisible()) await name.fill("Signed query fixture")
  await page.getByLabel("Email").fill(email)
  const [response] = await Promise.all([
    page.waitForResponse(/\/api\/auth\/email-otp\/send-verification-otp$/),
    page.getByRole("button", { name: "Continue", exact: true }).click(),
  ])
  return `${response.status()} ${await response.text()}`
}

export const codeSent = '200 {"success":true}'
