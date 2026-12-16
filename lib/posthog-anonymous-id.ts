import { z } from "zod"

const anonymousIdentity = z.object({
  $user_state: z.literal("anonymous"),
  distinct_id: z.uuid(),
})

export function readPostHogAnonymousId(cookie: string | null | undefined) {
  if (!cookie) return undefined

  try {
    const identity = anonymousIdentity.safeParse(JSON.parse(cookie))
    return identity.data?.distinct_id
  } catch {
    return undefined
  }
}
