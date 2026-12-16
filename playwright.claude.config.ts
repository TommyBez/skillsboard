import { defineConfig } from "@playwright/test"

const baseURL = process.env.BETTER_AUTH_URL ?? "http://localhost:3100"
const fixturePort = process.env.CLAUDE_OIDC_FIXTURE_PORT ?? "3417"
const env = { BETTER_AUTH_URL: baseURL, CLAUDE_OIDC_FIXTURE_PORT: fixturePort }

export default defineConfig({
  testDir: "./e2e/claude",
  workers: 1,
  reporter: process.env.CI ? [["github"], ["list"]] : "list",
  use: { baseURL },
  webServer: [
    {
      command: "node e2e/claude/oidc-fixture.mjs",
      url: `http://127.0.0.1:${fixturePort}/health`,
      env: { ...env, CLAUDE_FIXTURE_STALL_DISCOVERY: "true" },
    },
    {
      command: `pnpm exec next start -p ${new URL(baseURL).port}`,
      url: `${baseURL}/api/health`,
      env: {
        ...env,
        VERCEL_ENV: "development",
        CLAUDE_SIGN_IN_ENABLED: "true",
        CLAUDE_OIDC_CLIENT_ID: "skillsboard-claude-fixture",
        CLAUDE_OIDC_CLIENT_SECRET: "fixture-only",
      },
      timeout: 120_000,
      stderr: "pipe",
    },
  ],
})
