import { realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"

// Checks that `## Demo video` links a video or explains why UX/UI is unaffected.
// In CI the body is read from the GitHub API at run time (PR_NUMBER);
// locally it comes from the PR_BODY environment variable. Either way the
// untrusted text never passes through a shell script.

export const SECTION_HEADING = /^##[ \t]+demo video[ \t]*#*[ \t]*$/i
export const NEXT_SECTION_HEADING = /^#{1,2}[ \t]/
export const PENDING_LINE = /^[ \t]*pending upload\b/i
export const VIDEO_EXTENSION = /\.(mp4|webm|mov)$/i
export const MEDIA_REPOSITORY = "TommyBez/skillsboard"
export const MEDIA_RELEASE_TAG = "pr-media"
// Only this repository's pr-media prerelease, see scripts/pr-demo-video.mjs.
// Tags are case-sensitive, so the path is matched exactly.
const MEDIA_RELEASE_PATH = new RegExp(
  `^/${MEDIA_REPOSITORY}/releases/download/${MEDIA_RELEASE_TAG}/[^/]+$`,
)
// Hosts such as github.com.evil.example that only pretend to be GitHub.
const GITHUB_LOOKALIKE_HOST = /(^|\.)github\.com\./i
const URL_CANDIDATE = /https:\/\/[^\s<>()[\]"'`]+/gi
const NO_IMPACT_LINE = /^(?:[-*+][ \t]+)?(?:\*\*|__|`+)?No UX\/UI impact(?:\*\*|__|`+)?(?:[ \t]*:(.*))?$/i
const MOTIVATION_PLACEHOLDERS = new Set([
  "explain why", "tbd", "todo", "n a", "none", "x", "pending upload",
])

function readDemoVideoSection(body) {
  // HTML comments hold the template's guidance, so their contents never count.
  const lines = String(body ?? "")
    .replace(/<!--[\s\S]*?(-->|$)/g, "")
    .split(/\r?\n/)
  const start = lines.findIndex((line) => SECTION_HEADING.test(line.trim()))
  if (start === -1) return { reason: "missing-section" }

  const remaining = lines.slice(start + 1)
  if (remaining.some((line) => SECTION_HEADING.test(line.trim()))) {
    return { reason: "duplicate-section" }
  }
  const section = []
  for (const line of remaining) {
    if (NEXT_SECTION_HEADING.test(line.trimStart())) break
    section.push(line)
  }
  return { section: section.join("\n") }
}

export function isVideoUrl(candidate) {
  let url
  try {
    url = new URL(candidate)
  } catch {
    return false
  }
  if (url.protocol !== "https:") return false
  if (url.hostname === "github.com") {
    // On github.com only uploads and the pr-media prerelease count; other
    // releases, tags and repositories do not.
    return (
      /^\/user-attachments\/assets\/[^/]+/.test(url.pathname) ||
      (MEDIA_RELEASE_PATH.test(url.pathname) &&
        VIDEO_EXTENSION.test(url.pathname))
    )
  }
  if (GITHUB_LOOKALIKE_HOST.test(url.hostname)) return false
  return VIDEO_EXTENSION.test(url.pathname)
}

export function findDemoVideoLinks(section) {
  return (section.match(URL_CANDIDATE) ?? [])
    .map((candidate) => candidate.replace(/[.,;:!?]+$/, ""))
    .filter(isVideoUrl)
}

export function checkDemoVideo(body) {
  const { section, reason } = readDemoVideoSection(body)
  if (reason) {
    return { ok: false, reason, links: [] }
  }
  const links = findDemoVideoLinks(section)
  const lines = section.split("\n").map((line) => line.trim()).filter(Boolean)
  if (lines.some((line) => PENDING_LINE.test(line))) {
    return { ok: false, reason: "pending-upload", links }
  }
  const declarations = lines.map((line) => line.match(NO_IMPACT_LINE)).filter(Boolean)
  if (declarations.length > 0) {
    if (links.length > 0) {
      return { ok: false, reason: "conflicting-options", links }
    }
    if (declarations.length > 1) {
      return { ok: false, reason: "duplicate-declaration", links }
    }
    const motivation = (declarations[0][1] ?? "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim()
    if (!/\p{L}/u.test(motivation) || MOTIVATION_PLACEHOLDERS.has(motivation)) {
      return { ok: false, reason: "invalid-motivation", links }
    }
    return { ok: true, reason: null, links }
  }
  if (links.length === 0) {
    return { ok: false, reason: "missing-choice", links }
  }
  return { ok: true, reason: null, links }
}

const HOW_TO_FIX = [
  "Under `## Demo video`, replace any placeholder with exactly one option:",
  "  - If the change may affect UX/UI, link a hosted demo video. When in doubt, record one.",
  "  - Otherwise, write `No UX/UI impact: [explain why]` with your reason on the same line.",
  "Accepted links:",
  "  - an https URL ending in .mp4, .webm or .mov (a query string is fine)",
  "  - a GitHub upload: https://github.com/user-attachments/assets/...",
  "    (drag the video file into the PR description editor to get one)",
  `  - a pr-media asset: https://github.com/${MEDIA_REPOSITORY}/releases/download/${MEDIA_RELEASE_TAG}/<file>.webm`,
  "    (run `pnpm pr:video <pr-number> <file>` to upload and link one)",
  "HTML comments are ignored.",
].join("\n")

const PROBLEMS = {
  "missing-section": "The PR description has no `## Demo video` section.",
  "duplicate-section": "Keep only one `## Demo video` heading.",
  "missing-choice": "The `## Demo video` section needs a video link or a no-impact declaration.",
  "pending-upload": "Replace the pending upload placeholder.",
  "conflicting-options": "Choose either a video or a no-impact declaration.",
  "duplicate-declaration": "Keep only one `No UX/UI impact:` declaration.",
  "invalid-motivation": "The no-impact declaration needs a reason on the same line.",
}

export function formatResult(result) {
  if (result.ok) {
    return result.links.length > 0
      ? `Demo video found: ${result.links.join(", ")}`
      : "No UX/UI impact declared with a reason."
  }
  return `${PROBLEMS[result.reason]}\n\n${HOW_TO_FIX}`
}

// True when the module at `moduleUrl` is the script node was started with.
// Both sides go through realpath: on macOS /tmp is a symlink to /private/tmp,
// so a plain URL comparison fails and the script would exit silently.
export function isEntryPoint(moduleUrl, scriptPath = process.argv[1]) {
  if (!scriptPath) return false
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(scriptPath)
  } catch {
    return false
  }
}

// The pull_request event payload is a snapshot taken when the event fired, so
// a run for a push made before the description was updated (or a re-run of
// that job) would keep checking the old text. With PR_NUMBER set, read the
// description and draft state as they are now.
export async function readPullRequest(env = process.env, fetchImpl = fetch) {
  if (!env.PR_NUMBER) return { body: env.PR_BODY, draft: false }
  if (!/^[1-9]\d*$/.test(env.PR_NUMBER)) {
    throw new Error(`PR_NUMBER must be a positive integer, got "${env.PR_NUMBER}".`)
  }
  const repository = env.GITHUB_REPOSITORY ?? MEDIA_REPOSITORY
  if (!/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(repository)) {
    throw new Error(`Unexpected repository "${repository}".`)
  }
  const api = env.GITHUB_API_URL ?? "https://api.github.com"
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  }
  if (env.GITHUB_TOKEN) headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`
  const response = await fetchImpl(
    `${api}/repos/${repository}/pulls/${env.PR_NUMBER}`,
    { headers },
  )
  if (!response.ok) {
    throw new Error(
      `Could not read the description of PR #${env.PR_NUMBER}: HTTP ${response.status}.`,
    )
  }
  const pullRequest = await response.json()
  return { body: pullRequest.body ?? "", draft: pullRequest.draft === true }
}

export async function readPullRequestBody(env = process.env, fetchImpl = fetch) {
  return (await readPullRequest(env, fetchImpl)).body
}

async function main() {
  let pullRequest
  try {
    pullRequest = await readPullRequest()
  } catch (error) {
    console.log(`::error title=Demo video check could not run::${error.message}`)
    process.exitCode = 1
    return
  }
  // The workflow skips drafts, but a re-run replays the original event, so a
  // run started while the PR was a draft can land here after it went ready
  // (and must check it), or while it is still a draft (nothing to check yet;
  // marking it ready triggers a fresh run).
  if (pullRequest.draft) {
    console.log("::notice title=Demo video not checked::The PR is a draft; the check runs when it is marked ready for review.")
    return
  }
  const body = pullRequest.body
  const result = checkDemoVideo(body)
  if (result.ok) {
    console.log(formatResult(result))
  } else {
    const [problem, ...rest] = formatResult(result).split("\n")
    // `::error::` makes GitHub show the problem as an annotation on the run.
    console.log(`::error title=Demo video section invalid::${problem}`)
    console.log(rest.join("\n"))
    process.exitCode = 1
  }
}

if (isEntryPoint(import.meta.url)) await main()
