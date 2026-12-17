import { cn } from "@/lib/utils"

/**
 * An email address shown as text. Session Replay masks inputs, not text, and a
 * dead click reports the text under it; PostHog skips this class in both.
 */
export function PrivateEmail({ children, className }: { children: string; className?: string }) {
  return <span className={cn("ph-no-capture", className)}>{children}</span>
}
