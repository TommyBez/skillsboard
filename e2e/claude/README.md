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

On an auth page, the callback puts its result in a signed JWT in `claude_error`. If a verified OAuth query already owns that name, append underscores until the name is free (`claude_error_`, `claude_error__`, and so on). The app verifies the result independently of the OAuth query and uses `claude_error` when the query signature is missing, invalid or expired. For `account_not_linked`, the result carries an opaque `attemptId`. In runtime fixtures, read it from the callback JWT and send it as `x-claude-otp-attempt` on `POST /api/auth/sign-in/email-otp`, using the same cookie jar as the Claude callback. The browser form preserves that JWT when switching between sign-in and sign-up before completing OTP.

The CI suite exercises stalled JWKS and token requests. The privacy test points the server PostHog SDK at the loopback fixture and checks that its positive controls arrive without any DNT or GPC events in between. It starts both services against the MCP runtime job's disposable PostgreSQL 17 database. To run it locally after a build, set the database URL, a throwaway Better Auth secret and `BETTER_AUTH_URL=http://localhost:3100`, then run `pnpm exec playwright test --config playwright.claude.config.ts`.

## UI contract

Use `CLAUDE_CLIENT_ANALYTICS_EVENT` for the Claude button click. The callback records exactly one success event for its new session. It records `user_signed_up` when that callback created the user, and `user_signed_in` otherwise. Keep OTP signup attribution as `email_otp`: when fallback OTP creates the user, the callback has already ended and the OTP hook records `claude_account_linked` with `link_type: "after_otp"` when it assigns the Claude subject.

Read `CLAUDE_OTP_LINK_ERROR_HEADER` from the successful OTP response before continuing to the return destination. `isClaudeOtpLinkError` recognizes `intent_unavailable` for expired or consumed intents. The session is valid and the response clears the signed intent reference. The database intent lasts five minutes. Its opaque cookie lasts thirty minutes so late OTP can still report the outcome. Claude honors `DNT: 1` and `Sec-GPC: 1` on sign-in, callback and fallback OTP requests.
