import { oauthProviderClient } from "@better-auth/oauth-provider/client"
import { createAuthClient } from "better-auth/react"
import { emailOTPClient, organizationClient } from "better-auth/client/plugins"

// Forms navigate themselves so they can show an outcome before leaving.
const disableDefaultFetchPlugins = true

export const authClient = createAuthClient({
  disableDefaultFetchPlugins,
  plugins: [organizationClient(), oauthProviderClient()],
})

// AuthEntry supplies the verified OAuth query explicitly for sign-in requests.
export const authEntryClient = createAuthClient({
  disableDefaultFetchPlugins,
  plugins: [emailOTPClient()],
})
