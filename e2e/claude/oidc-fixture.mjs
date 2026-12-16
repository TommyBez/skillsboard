import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto"
import { createServer } from "node:http"

const port = Number(process.env.CLAUDE_OIDC_FIXTURE_PORT || 3417)
const appOrigin = process.env.BETTER_AUTH_URL || "http://localhost:3000"
const issuer = `http://127.0.0.1:${port}`
const redirectUri = `${appOrigin}/api/auth/callback/claude`
const clientId = "skillsboard-claude-fixture"
const clientSecret = "fixture-only"
const codes = new Map()
let stallNextJwks = false
let stalledJwksRequests = 0
let discoveryRequests = 0
const algorithms = {
  ES256: { ...generateKeyPairSync("ec", { namedCurve: "P-256" }), hash: "sha256" },
  ES384: { ...generateKeyPairSync("ec", { namedCurve: "P-384" }), hash: "sha384" },
}

function json(response, status, value) {
  response.writeHead(status, { "content-type": "application/json" })
  response.end(JSON.stringify(value))
}

function jwt(claims, alg) {
  const { privateKey, hash } = algorithms[alg]
  const header = Buffer.from(JSON.stringify({ alg, kid: alg })).toString("base64url")
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url")
  const input = `${header}.${payload}`
  const signature = sign(hash, Buffer.from(input), { key: privateKey, dsaEncoding: "ieee-p1363" })
  return `${input}.${signature.toString("base64url")}`
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, issuer)
  if (url.pathname === "/health") {
    return json(response, 200, { stalledJwksRequests, discoveryRequests })
  }
  if (url.pathname === "/.well-known/openid-configuration") {
    discoveryRequests++
    if (process.env.CLAUDE_FIXTURE_STALL_DISCOVERY === "true") return
    return json(response, 200, {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      userinfo_endpoint: `${issuer}/userinfo`,
      jwks_uri: `${issuer}/jwks`,
      id_token_signing_alg_values_supported: Object.keys(algorithms),
      authorization_response_iss_parameter_supported: true,
    })
  }
  if (url.pathname === "/jwks") {
    if (stallNextJwks) {
      stallNextJwks = false
      stalledJwksRequests++
      return
    }
    return json(response, 200, {
      keys: Object.entries(algorithms).map(([alg, { publicKey }]) => ({
        ...publicKey.export({ format: "jwk" }), alg, kid: alg, use: "sig",
      })),
    })
  }
  if (url.pathname === "/authorize") {
    const params = url.searchParams
    if (params.get("client_id") !== clientId || params.get("redirect_uri") !== redirectUri ||
        params.get("response_type") !== "code" || params.get("scope") !== "openid email profile" ||
        params.get("code_challenge_method") !== "S256" || !params.get("code_challenge") ||
        !params.get("state") || !params.get("nonce")) {
      return json(response, 400, { error: "invalid_request" })
    }
    const defaults = { sub: "local-claude-user", email: "claude@skillsboard.invalid", email_verified: true }
    let scenario = {}
    try {
      if (params.has("login_hint")) scenario = JSON.parse(params.get("login_hint"))
    } catch {
      return json(response, 400, { error: "invalid_login_hint" })
    }
    const callback = new URL(redirectUri)
    callback.searchParams.set("state", params.get("state"))
    if (scenario.mode !== "missing_iss") {
      callback.searchParams.set("iss", scenario.mode === "wrong_iss" ? appOrigin : issuer)
    }
    if (scenario.mode === "access_denied") {
      callback.searchParams.set("error", "access_denied")
      callback.searchParams.set("error_description", "Fixture cancellation")
    } else {
      const code = randomUUID()
      codes.set(code, {
        challenge: params.get("code_challenge"),
        nonce: params.get("nonce"),
        mode: scenario.mode,
        claims: scenario.claims ?? defaults,
      })
      const expiry = setTimeout(() => codes.delete(code), 60_000)
      expiry.unref()
      callback.searchParams.set("code", code)
    }
    response.writeHead(302, { location: callback.href })
    return response.end()
  }
  if (url.pathname === "/token" && request.method === "POST") {
    let input = ""
    for await (const chunk of request) input += chunk
    const params = new URLSearchParams(input)
    const key = params.get("code")
    const record = codes.get(key)
    codes.delete(key)
    const challenge = createHash("sha256").update(params.get("code_verifier") ?? "").digest("base64url")
    if (!record || record.challenge !== challenge || params.get("client_id") !== clientId ||
        params.get("client_secret") !== clientSecret || request.headers.authorization ||
        params.get("grant_type") !== "authorization_code" || params.get("redirect_uri") !== redirectUri ||
        record.mode === "token_error") {
      return json(response, 400, { error: "invalid_grant" })
    }
    const now = Math.floor(Date.now() / 1000)
    const claims = {
      ...record.claims,
      iss: issuer, aud: clientId, iat: now, exp: now + 300,
      nonce: record.mode === "wrong_nonce" ? "wrong-nonce" : record.nonce,
    }
    if (record.mode === "stalled_jwks") stallNextJwks = true
    return json(response, 200, {
      token_type: "Bearer",
      access_token: "fixture-access-token",
      id_token: record.mode === "missing_token" ? undefined :
        jwt(claims, record.mode === "wrong_alg" ? "ES384" : "ES256"),
    })
  }
  if (url.pathname === "/userinfo") {
    return json(response, 200, { sub: "userinfo-only", email: "userinfo@skillsboard.invalid" })
  }
  return json(response, 404, { error: "not_found" })
})

server.listen(port, "127.0.0.1", () => {
  console.log(`Claude OIDC fixture listening on ${issuer}`)
})
