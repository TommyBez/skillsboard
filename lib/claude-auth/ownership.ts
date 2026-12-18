import { createHash, randomUUID } from "node:crypto"
import { and, eq, gt } from "drizzle-orm"
import { z } from "zod"

import { CLAUDE_PROVIDER_ID, type ClaudeAuthPage } from "@/lib/claude-auth/contract"
import { claudeOtpAttemptId, type ClaudeOtpAttemptId } from "@/lib/claude-auth/entry-result"
import { asciiEmail } from "@/lib/claude-auth/policy"
import { db } from "@/lib/db"
import { account, user, verification } from "@/lib/db/schema"

const CLAUDE_INTENT_TTL = 300

const intentSchema = z.object({
  sub: z.string().min(1),
  email: z.email(),
  userId: z.string().min(1).optional(),
  page: z.enum(["sign-in", "sign-up"]).optional(),
  analyticsOptOut: z.boolean().optional(),
})
type Intent = z.infer<typeof intentSchema>

export function claudeAccountId(sub: string) {
  return `${CLAUDE_PROVIDER_ID}:${createHash("sha256").update(sub).digest("hex")}`
}

function accountSubject(sub: string) {
  return and(eq(account.providerId, CLAUDE_PROVIDER_ID), eq(account.accountId, sub))
}

export async function findClaudeOwner(sub: string) {
  const [owner] = await db.select({ id: user.id, email: user.email })
    .from(account)
    .innerJoin(user, eq(account.userId, user.id))
    .where(accountSubject(sub))
    .limit(1)
  return owner
}

export async function findClaudeEmailMatch(email: string) {
  const [match] = await db.select({ id: user.id, emailVerified: user.emailVerified })
    .from(user).where(eq(user.email, email)).limit(1)
  return match
}

export async function createClaudeOtpIntent(intent: Intent) {
  const attemptId = claudeOtpAttemptId.parse(randomUUID())
  const id = `claude-otp:${attemptId}`
  await db.insert(verification).values({
    id,
    identifier: id,
    value: JSON.stringify(intent),
    expiresAt: new Date(Date.now() + CLAUDE_INTENT_TTL * 1000),
  })
  return attemptId
}

function liveIntent(attemptId: ClaudeOtpAttemptId) {
  const id = `claude-otp:${attemptId}`
  return and(
    eq(verification.id, id),
    eq(verification.identifier, id),
    gt(verification.expiresAt, new Date()),
  )
}

export async function readClaudeOtpIntent(attemptId: ClaudeOtpAttemptId) {
  const [row] = await db.select({ value: verification.value })
    .from(verification).where(liveIntent(attemptId)).limit(1)
  return row ? intentSchema.parse(JSON.parse(row.value)) : null
}

type OtpLinkResult = {
  status: "linked" | "conflict" | "unavailable"
  page?: ClaudeAuthPage
  analyticsOptOut?: boolean
}

export function finalizeClaudeOtpIntent(
  attemptId: ClaudeOtpAttemptId,
  otpUser: { id: string; email: string; emailVerified: boolean },
) {
  return db.transaction(async (tx): Promise<OtpLinkResult | null> => {
    const [row] = await tx.delete(verification).where(liveIntent(attemptId))
      .returning({ value: verification.value })
    if (!row) return { status: "unavailable" }

    const { sub, email, userId: expectedUserId, page, analyticsOptOut } = intentSchema.parse(JSON.parse(row.value))
    const userId = otpUser.id
    if ((expectedUserId !== undefined && userId !== expectedUserId) ||
        !otpUser.emailVerified || asciiEmail(otpUser.email) !== email) {
      return null
    }

    const [currentUser] = await tx.select({ email: user.email, emailVerified: user.emailVerified })
      .from(user).where(eq(user.id, userId)).for("update")
    if (!currentUser?.emailVerified || asciiEmail(currentUser.email) !== email) return null

    const [existing] = await tx.select({ userId: account.userId })
      .from(account).where(accountSubject(sub)).limit(1)
    if (existing) return existing.userId === userId ? null : { status: "conflict", page, analyticsOptOut }

    const [created] = await tx.insert(account).values({
      id: claudeAccountId(sub),
      accountId: sub,
      providerId: CLAUDE_PROVIDER_ID,
      userId,
      updatedAt: new Date(),
    }).onConflictDoNothing({ target: account.id }).returning({ id: account.id })
    if (created) return { status: "linked", page, analyticsOptOut }

    const [winner] = await tx.select({ userId: account.userId })
      .from(account).where(eq(account.id, claudeAccountId(sub))).limit(1)
    return winner?.userId === userId ? null : { status: "conflict", page, analyticsOptOut }
  })
}
