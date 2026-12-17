export function suppressClaudeAnalytics(
  headers: Pick<Headers, "get"> | null | undefined,
  priorOptOut?: unknown,
): boolean {
  return priorOptOut === true || headers?.get("DNT") === "1" || headers?.get("Sec-GPC") === "1"
}
