import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import { test } from "node:test"

import { exportJWK, generateKeyPair, SignJWT } from "jose"
import pg from "pg"

import "./helpers/register-app-aliases.mjs"

const origin = "http://localhost:3100"
const resource = `${origin}/api/mcp`
const challenge = `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/api/mcp", scope="skills:read"`

async function assertChallenge(response, message) {
  assert.equal(response.status, 401)
  assert.equal(response.headers.get("www-authenticate"), challenge)
  assert.equal(response.headers.get("content-type"), "application/json")
  assert.equal(response.headers.get("ratelimit-policy"), '"mcp";q=600;w=60')
  assert.equal(response.headers.get("ratelimit-limit"), "600")
  assert.equal(response.headers.get("skills-board-api-version"), "1")
  assert.equal(await response.text(), `{"jsonrpc":"2.0","error":{"code":-32000,"message":"${message}"},"id":null}`)
}

test("GET, POST and DELETE challenge without touching PostgreSQL when Authorization is absent", async (t) => {
  // This test file runs in its own Node test process.
  process.env.BETTER_AUTH_URL = origin
  process.env.BETTER_AUTH_SECRET = "mcp-test-fixture-not-a-production-secret"
  process.env.DATABASE_URL = "postgres://localhost:1/mcp-fixture"
  process.env.VERCEL_ENV = "development"

  const authModuleUrl = new URL("../lib/auth.ts", import.meta.url).href
  let authModuleResolutions = 0
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      // Next resolves this marker to an empty module in server bundles.
      if (specifier === "server-only") return { url: "data:text/javascript,", shortCircuit: true }
      const emailSender = {
        "@/lib/email/send-sign-in-otp": "sendSignInOtp",
        "@/lib/email/send-team-invitation": "sendTeamInvitation",
      }[specifier]
      if (emailSender) {
        return {
          url: `data:text/javascript,export function ${emailSender}() { throw new Error("Unexpected email") }`,
          shortCircuit: true,
        }
      }
      const resolved = nextResolve(specifier, context)
      // Resolution catches attempts to initialize auth before its async
      // OAuth resource seed reaches PostgreSQL.
      if (resolved.url === authModuleUrl) authModuleResolutions++
      return resolved
    },
  })
  t.after(() => hooks.deregister())

  // Keep the real pool and adapter, replacing only the PostgreSQL client I/O.
  const checkout = t.mock.method(pg.Pool.prototype, "connect")
  const poolQuery = t.mock.method(pg.Pool.prototype, "query")
  const connect = t.mock.method(pg.Client.prototype, "connect", (callback) => callback())
  const query = t.mock.method(pg.Client.prototype, "query", async () => ({
    command: "SELECT",
    rows: [{ id: "local-mcp-resource", identifier: resource }],
  }))
  t.mock.method(pg.Client.prototype, "end", (callback) => callback?.())

  const { pool } = await import("../lib/db/index.ts")
  t.after(() => pool.end())
  let connections = 0
  let acquisitions = 0
  pool.on("connect", () => { connections++ })
  pool.on("acquire", () => { acquisitions++ })

  const route = await import("../app/api/[transport]/route.ts")
  const methods = ["GET", "POST", "DELETE"]
  for (const method of methods) {
    const response = await route[method](new Request(resource, { method }))
    await assertChallenge(response, "missing authorization header")
    assert.equal(authModuleResolutions, 0, `${method} resolved Better Auth before a Bearer request`)
    assert.deepEqual({
      poolQueries: poolQuery.mock.callCount(),
      clientQueries: query.mock.callCount(),
      checkouts: checkout.mock.callCount(),
      clientConnections: connect.mock.callCount(),
      connections,
      acquisitions,
    }, { poolQueries: 0, clientQueries: 0, checkouts: 0, clientConnections: 0, connections: 0, acquisitions: 0 }, method)
  }

  // Only the Bearer request may resolve auth and start the provider's DB work.
  const invalid = await route.GET(new Request(resource, { headers: { authorization: "Bearer not-a-jwt" } }))
  await assertChallenge(invalid, "no token payload")
  assert.ok(authModuleResolutions > 0, "Bearer request did not resolve Better Auth")
  assert.ok(query.mock.callCount() > 0)
  assert.ok(checkout.mock.callCount() > 0)
  assert.ok(connect.mock.callCount() > 0)
  assert.ok(connections > 0)
  assert.ok(acquisitions > 0)

  const { publicKey, privateKey } = await generateKeyPair("EdDSA")
  const kid = "mcp-expired-token-fixture"
  const expired = await new SignJWT({ scope: "skills:read" })
    .setProtectedHeader({ alg: "EdDSA", kid })
    .setIssuer(`${origin}/api/auth`)
    .setAudience(resource)
    .setExpirationTime(1)
    .sign(privateKey)
  const jwk = { ...await exportJWK(publicKey), kid, alg: "EdDSA" }
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(String(url), `${origin}/api/auth/jwks`)
    return Response.json({ keys: [jwk] })
  })
  for (const method of methods) {
    for (const [authorization, message] of [
      ["Bearer not-a-jwt", "no token payload"],
      [`Bearer ${expired}`, "token expired"],
    ]) {
      const response = await route[method](new Request(resource, { method, headers: { authorization } }))
      await assertChallenge(response, message)
    }
  }
})
