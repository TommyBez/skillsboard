import { logger } from "@better-auth/core/env"
import { getOAuth2Tokens } from "better-auth/oauth2"
import { z } from "zod"

export async function readClaudeTokenResponse(response: Response) {
  try {
    return getOAuth2Tokens(z.record(z.string(), z.unknown()).parse(await response.json()))
  } catch (error) {
    logger.error("Unable to read Claude token response", error)
    throw new Error("Invalid Claude token response")
  }
}
