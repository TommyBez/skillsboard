import Link from "next/link"

const linkClassName = "font-medium text-foreground underline underline-offset-4 hover:text-primary"

export function TermsNotice({ action }: { action: string }) {
  return (
    <p className="text-center text-xs leading-relaxed text-muted-foreground">
      By {action}, you agree to the{" "}
      <Link className={linkClassName} href="/terms">
        Terms
      </Link>{" "}
      and acknowledge the{" "}
      <Link className={linkClassName} href="/privacy">
        Privacy Policy
      </Link>
      .
    </p>
  )
}
