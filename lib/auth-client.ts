import { oauthProviderClient } from "@better-auth/oauth-provider/client"
import { createAuthClient } from "better-auth/react"
import { emailOTPClient, organizationClient } from "better-auth/client/plugins"

export const authClient = createAuthClient({
  // Forms navigate themselves: an automatic redirect would leave before they can show an outcome.
  disableDefaultFetchPlugins: true,
  plugins: [emailOTPClient(), organizationClient(), oauthProviderClient()],
})
