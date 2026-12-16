# Claude OIDC fixture

Use an isolated, migrated PostgreSQL database on loopback. Start the fixture and the application in separate terminals. The fixture accepts the callback URI for the same `BETTER_AUTH_URL` used by the app.

```sh
BETTER_AUTH_URL=http://localhost:3000 node e2e/claude/oidc-fixture.mjs
```

```sh
DATABASE_URL=postgres://postgres:postgres@localhost:5432/skillsboard_ci \
BETTER_AUTH_URL=http://localhost:3000 \
BETTER_AUTH_SECRET=local-fixture-only-change-me-0000000000 \
CLAUDE_SIGN_IN_ENABLED=true \
CLAUDE_OIDC_CLIENT_ID=skillsboard-claude-fixture \
CLAUDE_OIDC_CLIENT_SECRET=fixture-only \
CLAUDE_OIDC_FIXTURE_PORT=3417 \
pnpm dev
```

The OAuth flow uses `POST /api/auth/sign-in/social` with `provider: "claude"`. Use `callbackURL`, `newUserCallbackURL`, and `errorCallbackURL` to carry the app's return paths. The fixture signs in as `claude@skillsboard.invalid` by default. To exercise another profile or an error, pass a JSON-encoded `loginHint`, for example `{"claims":{"sub":"fallback","email":"existing@skillsboard.invalid"}}` to require OTP for a new or existing email. Use the same email for OTP to complete the link. Local development accepts any six-digit OTP after the send step.

The CI suite keeps the discovery endpoint stalled and also exercises a stalled JWKS request. It starts both services against the MCP runtime job's disposable PostgreSQL 17 database. To run it locally after a build, set the database URL, a throwaway Better Auth secret and `BETTER_AUTH_URL=http://localhost:3100`, then run `pnpm exec playwright test --config playwright.claude.config.ts`.
