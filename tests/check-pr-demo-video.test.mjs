import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

import { parse as parseYaml } from "yaml"

import {
  checkDemoVideo,
  isVideoUrl,
  readPullRequest,
  readPullRequestBody,
} from "../scripts/check-pr-demo-video.mjs"
import { linkDemoVideo } from "../scripts/pr-demo-video.mjs"

const scriptPath = fileURLToPath(
  new URL("../scripts/check-pr-demo-video.mjs", import.meta.url),
)
const video = "https://github.com/TommyBez/skillsboard/releases/download/pr-media/pr-214-1a88034-demo.webm"
const noImpact = "No UX/UI impact: This change only updates the pull request check."
const claudeFooter = "🤖 Generated with [Claude Code](https://claude.com/claude-code)"

function body(demoSection, after = "## Risk\n\nLow.") {
  return `## What\n\nA change.\n\n## Demo video\n\n${demoSection}\n\n${after}\n`
}

function runScript(prBody, extraEnv = {}) {
  const env = { ...process.env }
  delete env.PR_BODY
  delete env.PR_NUMBER
  if (prBody !== undefined) env.PR_BODY = prBody
  Object.assign(env, extraEnv)
  return spawnSync(process.execPath, [scriptPath], { encoding: "utf8", env })
}

function fakeFetch(status, payload) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return { ok: status >= 200 && status < 300, status, json: async () => payload }
  }
  return { calls, fetchImpl }
}

const validBodies = {
  "an mp4 link": body("https://example.com/demo.mp4"),
  "a webm link": body("https://cdn.example.com/videos/demo.webm"),
  "a mov link": body("https://example.com/demo.mov"),
  "an uppercase extension": body("https://example.com/DEMO.MP4"),
  "a query string": body(
    "https://bucket.example.com/demo.mp4?X-Amz-Signature=abc&expires=1",
  ),
  "a GitHub user attachment": body(
    "https://github.com/user-attachments/assets/0f3c2a1e-1111-2222-3333-444455556666",
  ),
  "a markdown link": body("[Watch the demo](https://example.com/demo.webm)"),
  "an html video tag": body('<video src="https://example.com/demo.mp4"></video>'),
  "trailing punctuation": body("Recording: https://example.com/demo.mp4."),
  "a level-3 heading inside the section": body(
    "### Desktop\n\nhttps://example.com/demo.mp4",
  ),
  "a lowercase heading": "## demo video\nhttps://example.com/demo.mp4",
  "CRLF line endings": body("https://example.com/demo.mp4").replaceAll(
    "\n",
    "\r\n",
  ),
  "a pr-media release asset": body(video),
  "a pr-media release mov asset": body(
    "https://github.com/TommyBez/skillsboard/releases/download/pr-media/pr-7-abcdef0-demo.MOV",
  ),
  "the section at the end of the body":
    "## What\n\nx\n\n## Demo video\n\nhttps://example.com/demo.mp4",
  "a no-impact declaration": body(noImpact),
  "a lowercase no-impact declaration": body(noImpact.toLowerCase()),
  "a mixed-case no-impact declaration": body("nO Ux/uI ImPaCt: Backend logging only."),
  "a no-impact declaration without a space after the colon": body(noImpact.replace(": ", ":")),
  "a no-impact declaration with CRLF line endings": body(noImpact).replaceAll("\n", "\r\n"),
  "a no-impact declaration followed by the Claude Code footer": body(noImpact, claudeFooter),
  "a no-impact declaration in a bullet": body(`- ${noImpact}`),
  "a bold no-impact label": body(noImpact.replace("No UX/UI impact:", "**No UX/UI impact:**")),
  "a no-impact label in backticks": body(noImpact.replace("No UX/UI impact:", "`No UX/UI impact:`")),
}

const invalidBodies = {
  "an empty body": ["", "missing-section"],
  "no demo video section": [
    "## What\n\nhttps://example.com/demo.mp4\n",
    "missing-section",
  ],
  "a level-3 demo video heading": [
    "### Demo video\n\nhttps://example.com/demo.mp4\n",
    "missing-section",
  ],
  "an empty section": [body(""), "missing-choice"],
  "a pending note": [
    body("Pending upload — file recorded at /Users/me/demo.webm"),
    "pending-upload",
  ],
  "a pending placeholder even when a video is present": [
    body(`Pending upload\n${video}`),
    "pending-upload",
  ],
  "an unrecognized waiver": [body("Backend only."), "missing-choice"],
  "a commented-out waiver": [body(`<!-- ${noImpact} -->`), "missing-choice"],
  "a waiver without a colon or reason": [
    body("No UX/UI impact"),
    "invalid-motivation",
  ],
  "a waiver without a reason": [
    body("No UX/UI impact:   "),
    "invalid-motivation",
  ],
  "a waiver with the reason placeholder": [
    body("No UX/UI impact: [explain why]"),
    "invalid-motivation",
  ],
  "a waiver with its reason in a comment": [
    body("No UX/UI impact: <!-- Backend data cleanup. -->"),
    "invalid-motivation",
  ],
  "a waiver with its reason on another line": [
    body("No UX/UI impact:\nBackend data cleanup."),
    "invalid-motivation",
  ],
  "two waiver declarations": [
    body(`${noImpact}\n${noImpact}`),
    "duplicate-declaration",
  ],
  "two Demo video headings": [
    body(noImpact, `## demo video\n\n${video}`),
    "duplicate-section",
  ],
  "both a video and a waiver": [
    body(`${video}\n${noImpact}`),
    "conflicting-options",
  ],
  "a video and an incomplete waiver": [
    body(`${video}\nNo UX/UI impact:`),
    "conflicting-options",
  ],
  "a video after the waiver and footer in the same section": [
    body(noImpact, `${claudeFooter}\n\n${video}`),
    "conflicting-options",
  ],
  "a video and a Markdown-formatted waiver": [
    body(`${video}\n- **No UX/UI impact:** Backend logging only.`),
    "conflicting-options",
  ],
  "an http link": [body("http://example.com/demo.mp4"), "missing-choice"],
  "a non-video link": [body("https://example.com/demo.html"), "missing-choice"],
  "a video extension only in the query": [
    body("https://example.com/watch?file=demo.mp4"),
    "missing-choice",
  ],
  "a lookalike GitHub host": [
    body("https://github.com.evil.example/user-attachments/assets/abc"),
    "missing-choice",
  ],
  "a pr-media asset that is not a video": [
    body("https://github.com/TommyBez/skillsboard/releases/download/pr-media/notes.txt"),
    "missing-choice",
  ],
  "another release tag": [
    body("https://github.com/TommyBez/skillsboard/releases/download/v1.0.0/demo.webm"),
    "missing-choice",
  ],
  "a differently cased release tag": [
    body("https://github.com/TommyBez/skillsboard/releases/download/PR-MEDIA/demo.webm"),
    "missing-choice",
  ],
  "another repository's pr-media release": [
    body("https://github.com/someone/skillsboard/releases/download/pr-media/demo.webm"),
    "missing-choice",
  ],
  "a nested path under pr-media": [
    body("https://github.com/TommyBez/skillsboard/releases/download/pr-media/x/demo.webm"),
    "missing-choice",
  ],
  "any other github.com video path": [
    body("https://github.com/TommyBez/skillsboard/raw/main/demo.mp4"),
    "missing-choice",
  ],
  "a lookalike host for the pr-media release": [
    body(
      "https://github.com.evil.example/TommyBez/skillsboard/releases/download/pr-media/demo.webm",
    ),
    "missing-choice",
  ],
  "a lookalike subdomain host": [
    body("https://www.github.com.evil.example/demo.mp4"),
    "missing-choice",
  ],
  "a GitHub attachment without an id": [
    body("https://github.com/user-attachments/assets/"),
    "missing-choice",
  ],
  "a link only inside an html comment": [
    body("<!-- e.g. https://example.com/demo.mp4 -->"),
    "missing-choice",
  ],
  "a link after the next level-2 heading": [
    body("Coming soon.", "## Risk\n\nhttps://example.com/demo.mp4"),
    "missing-choice",
  ],
  "a link before the section": [
    "https://example.com/demo.mp4\n\n## Demo video\n\nTBD\n",
    "missing-choice",
  ],
  "a commented-out section heading": [
    "<!--\n## Demo video\nhttps://example.com/demo.mp4\n-->\n",
    "missing-section",
  ],
}

for (const [name, prBody] of Object.entries(validBodies)) {
  test(`passes with ${name}`, () => {
    const result = checkDemoVideo(prBody)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.reason, null)
  })
}

for (const [name, [prBody, reason]] of Object.entries(invalidBodies)) {
  test(`fails with ${name}`, () => {
    const result = checkDemoVideo(prBody)
    assert.equal(result.ok, false)
    assert.equal(result.reason, reason)
  })
}

for (const motivation of [
  "[explain why].", "`[explain why]`", "explain why", "(explain why)", "<explain why>",
  "TBD", "TODO", "N/A", "TBD.", "n/a.", "none", "x", "Pending upload", "...?!", "🚀✨",
]) {
  test(`rejects ${JSON.stringify(motivation)} as the no-impact reason`, () => {
    assert.equal(checkDemoVideo(body(`No UX/UI impact: ${motivation}`)).reason, "invalid-motivation")
  })
}

test("treats a null or undefined body as missing the section", () => {
  assert.equal(checkDemoVideo(null).reason, "missing-section")
  assert.equal(checkDemoVideo(undefined).reason, "missing-section")
})

test("isVideoUrl rejects strings that are not URLs", () => {
  assert.equal(isVideoUrl("not a url.mp4"), false)
})

test("the PR template requires replacing the placeholder with either option", async () => {
  const template = await readFile(
    new URL("../.github/pull_request_template.md", import.meta.url),
    "utf8",
  )
  for (const heading of ["What", "Why", "Verification", "Risk", "Demo video"]) {
    assert.match(template, new RegExp(`^## ${heading}$`, "m"))
  }
  assert.equal(checkDemoVideo(template).reason, "pending-upload")
  assert.equal(checkDemoVideo(linkDemoVideo(template, video).body).ok, true)
  assert.deepEqual(checkDemoVideo(template.replace(/^Pending upload$/m, noImpact)), {
    ok: true,
    reason: null,
    links: [],
  })
})

test("the script exits 1 with guidance when PR_BODY has neither option", () => {
  const run = runScript(body("TBD"))
  assert.equal(run.status, 1)
  assert.match(run.stdout, /::error title=Demo video section invalid::/)
  assert.match(run.stdout, /user-attachments\/assets/)
  assert.match(run.stdout, /No UX\/UI impact: \[explain why\]/)
})

test("the script exits 1 when PR_BODY is unset", () => {
  const run = runScript(undefined)
  assert.equal(run.status, 1)
  assert.match(run.stdout, /no `## Demo video` section/)
})

test("the script reports a missing reason even when there is a footer", () => {
  const run = runScript(body("No UX/UI impact:", claudeFooter))
  assert.equal(run.status, 1)
  assert.match(run.stdout, /The no-impact declaration needs a reason on the same line\./)
})

test("the script exits 0 when PR_BODY links a video", () => {
  const run = runScript(body("https://example.com/demo.mp4"))
  assert.equal(run.status, 0)
  assert.match(run.stdout, /Demo video found: https:\/\/example\.com\/demo\.mp4/)
})

test("readPullRequestBody uses PR_BODY when PR_NUMBER is unset", async () => {
  const { calls, fetchImpl } = fakeFetch(200, { body: "from api" })
  assert.equal(await readPullRequestBody({ PR_BODY: "local" }, fetchImpl), "local")
  assert.equal(calls.length, 0)
})

test("readPullRequestBody reads the current description from the API", async () => {
  const { calls, fetchImpl } = fakeFetch(200, { body: "## Demo video\n" })
  const body = await readPullRequestBody(
    {
      PR_NUMBER: "214",
      PR_BODY: "stale event payload",
      GITHUB_REPOSITORY: "TommyBez/skillsboard",
      GITHUB_API_URL: "https://api.github.com",
      GITHUB_TOKEN: "test-token",
    },
    fetchImpl,
  )
  assert.equal(body, "## Demo video\n")
  assert.equal(calls[0].url, "https://api.github.com/repos/TommyBez/skillsboard/pulls/214")
  assert.equal(calls[0].init.headers.Authorization, "Bearer test-token")
})

test("readPullRequestBody treats an empty description as empty", async () => {
  const { fetchImpl } = fakeFetch(200, { body: null })
  assert.equal(await readPullRequestBody({ PR_NUMBER: "1" }, fetchImpl), "")
})

test("readPullRequestBody fails closed when the API errors", async () => {
  const { fetchImpl } = fakeFetch(404, {})
  await assert.rejects(
    readPullRequestBody({ PR_NUMBER: "214", PR_BODY: "https://example.com/a.mp4" }, fetchImpl),
    /Could not read the description of PR #214: HTTP 404/,
  )
})

test("readPullRequestBody rejects malformed inputs before any request", async () => {
  const { calls, fetchImpl } = fakeFetch(200, { body: "" })
  await assert.rejects(readPullRequestBody({ PR_NUMBER: "1; rm -rf /" }, fetchImpl), /positive integer/)
  await assert.rejects(
    readPullRequestBody({ PR_NUMBER: "1", GITHUB_REPOSITORY: "../evil" }, fetchImpl),
    /Unexpected repository/,
  )
  assert.equal(calls.length, 0)
})

test("the script fails when the description cannot be read", () => {
  const run = runScript(body("https://example.com/demo.mp4"), { PR_NUMBER: "not-a-number" })
  assert.equal(run.status, 1)
  assert.match(run.stdout, /::error title=Demo video check could not run::/)
})

test("readPullRequest reports the live draft state", async () => {
  const { fetchImpl: draftFetch } = fakeFetch(200, { body: "", draft: true })
  assert.deepEqual(await readPullRequest({ PR_NUMBER: "1" }, draftFetch), { body: "", draft: true })
  const { fetchImpl: readyFetch } = fakeFetch(200, { body: "text" })
  assert.deepEqual(await readPullRequest({ PR_NUMBER: "1" }, readyFetch), { body: "text", draft: false })
  assert.deepEqual(await readPullRequest({ PR_BODY: "local" }), { body: "local", draft: false })
})

// Serves one pull request from a local API so the script runs end to end.
async function runScriptAgainstApi(pullRequest) {
  const server = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json")
    response.end(JSON.stringify(pullRequest))
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  try {
    const env = { ...process.env, PR_NUMBER: "7", GITHUB_API_URL: `http://127.0.0.1:${server.address().port}` }
    delete env.PR_BODY
    delete env.GITHUB_TOKEN
    const child = spawn(process.execPath, [scriptPath], { env })
    let stdout = ""
    child.stdout.on("data", (chunk) => (stdout += chunk))
    const status = await new Promise((resolve) => child.on("close", resolve))
    return { status, stdout }
  } finally {
    server.close()
  }
}

test("a re-run on a PR that is still a draft passes without checking", async () => {
  const run = await runScriptAgainstApi({ body: "", draft: true })
  assert.equal(run.status, 0)
  assert.match(run.stdout, /::notice title=Demo video not checked::The PR is a draft/)
})

test("a re-run on a PR that is now ready checks the live description", async () => {
  const run = await runScriptAgainstApi({ body: "", draft: false })
  assert.equal(run.status, 1)
  assert.match(run.stdout, /::error title=Demo video section invalid::/)
})

test("a ready PR passes when the live description gives a no-impact reason", async () => {
  const run = await runScriptAgainstApi({ body: body(noImpact), draft: false })
  assert.equal(run.status, 0)
  assert.match(run.stdout, /No UX\/UI impact declared with a reason/)
})

test("the workflow uses the base checker and skips drafts except on re-runs", async () => {
  const workflow = await readFile(
    new URL("../.github/workflows/pr-demo-video.yml", import.meta.url),
    "utf8",
  )
  assert.match(workflow, /types: \[opened, edited, synchronize, reopened, ready_for_review\]/)
  assert.match(workflow, /if: github\.event\.pull_request\.draft == false \|\| github\.run_attempt > 1/)

  const fetchStep = parseYaml(workflow).jobs["demo-video"].steps.find(
    (step) => step.name === "Fetch checker script",
  )
  assert.equal(fetchStep?.env?.BASE_SHA, "${{ github.event.pull_request.base.sha }}")
  assert.match(fetchStep.run, /^git -C checker fetch .+ "\$BASE_SHA"$/m)
  assert.doesNotMatch(fetchStep.run, /\$(?:GITHUB_SHA\b|\{GITHUB_SHA\})/)
})
