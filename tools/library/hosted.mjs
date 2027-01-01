// Hosted test only. The caller supplies short-lived synthetic sessions in memory.
// Never pass project management tokens, R2 credentials or a service role to Chromium.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
import { chromium } from "playwright-core"

export function testTone() {
  const bytes = Buffer.alloc(44 + 16000)
  bytes.write("RIFF")
  bytes.write("WAVEfmt ", 8)
  bytes.write("data", 36)
  for (const [offset, value] of [
    [4, bytes.length - 8],
    [16, 16],
    [24, 8000],
    [28, 16000],
    [40, bytes.length - 44],
  ])
    bytes.writeUInt32LE(value, offset)
  for (const [offset, value] of [
    [20, 1],
    [22, 1],
    [32, 2],
    [34, 16],
  ])
    bytes.writeUInt16LE(value, offset)
  for (let i = 0; i < 8000; i++)
    bytes.writeInt16LE(Math.round(800 * Math.sin((2 * Math.PI * 440 * i) / 8000)), 44 + i * 2)
  return bytes
}

const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !/^(SUPABASE_|VITE_|R2_|LIBRARY_|CLOUDFLARE_)/.test(name),
  ),
)
const build = (env) => execFileSync("npm", ["run", "build"], { env, stdio: "pipe" })

export function hostedTarget({ project, anon, sessions, bucket }) {
  assert.equal(project.name, "samplewizard-library-test")
  assert.match(project.ref, /^[a-z]{20}$/)
  assert.ok(bucket.split("-").includes("test"))
  const claims = (token) => JSON.parse(Buffer.from(token.split(".")[1], "base64url"))
  assert.ok(claims(anon).role === "anon" && claims(anon).ref === project.ref)
  const url = "https://" + project.ref + ".supabase.co"
  const endpoint = url + "/functions/v1/library"
  assert.equal(sessions.length, 2)
  assert.notEqual(sessions[0].email, sessions[1].email)
  for (const { token, email } of sessions) {
    const user = claims(token)
    assert.ok(
      user.email === email && email.endsWith("@example.test") && user.iss === url + "/auth/v1",
    )
  }
  const dir = resolve("dist")
  return {
    url,
    endpoint,
    dir,
    cleanEnv,
    buildTest: () =>
      build({
        ...cleanEnv,
        VITE_LIBRARY_URL: endpoint,
        VITE_SUPABASE_URL: url,
        VITE_SUPABASE_ANON_KEY: anon,
      }),
    restoreBuild: () => build(cleanEnv),
  }
}

export async function hosted({ project, anon, sessions, origin, bucket, name }) {
  assert.match(name, /^tone-[a-z0-9]+$/)
  const { endpoint, dir, buildTest, restoreBuild } = hostedTarget({
    project,
    anon,
    sessions,
    bucket,
  })
  const bytes = testTone()
  const title = name + ".wav"
  async function profile(session, save) {
    const browser = await chromium.launchPersistentContext("", {
      env: cleanEnv,
      channel: "chromium",
      headless: true,
      args: ["--disable-extensions-except=" + dir, "--load-extension=" + dir],
    })
    try {
      const worker = browser.serviceWorkers()[0] ?? (await browser.waitForEvent("serviceworker"))
      assert.ok(worker.url().startsWith(origin + "/"))
      const page = await browser.newPage()
      page.setDefaultTimeout(25000)
      await page.goto(origin + "/index.html")
      await page.evaluate((input) => chrome.storage.local.set(input), {
        new_recording: {
          tabName: name,
          recording: "data:audio/wav;base64," + bytes.toString("base64"),
        },
        samplewizard_jwt: session.token,
      })
      let gets = 0
      let puts = 0
      let invalid = false
      page.on("response", (r) => {
        const target = new URL(r.url())
        if (target.hostname.endsWith(".r2.cloudflarestorage.com")) {
          if (!target.pathname.startsWith("/" + bucket + "/")) invalid = true
          if (r.request().method() === "GET") gets++
          if (r.request().method() === "PUT") puts++
        }
        if (r.url() === endpoint && r.request().method() === "POST")
          console.log("Library", r.request().postDataJSON().action, r.status())
      })
      await page.reload()
      await page
        .getByText(/active subscription/)
        .first()
        .waitFor()
      const listing = page.waitForResponse(
        (r) =>
          r.url() === endpoint &&
          r.request().method() === "POST" &&
          r.request().postDataJSON().action === "list",
      )
      await worker.evaluate(
        (email) =>
          chrome.runtime
            .sendMessage({
              type: "set-user-data",
              data: { paid: true, email },
            })
            .catch(() => {}),
        session.email,
      )
      const response = await listing
      assert.equal(response.status(), 200)
      const items = (await response.json()).items
      if (save && !items.some((entry) => entry.name === title)) {
        await page.getByText("Save to library", { exact: true }).click()
        await page.getByText("Saved to library!", { exact: true }).waitFor()
        assert.equal(puts, 1)
      }
      await page.locator('[data-test="libraryTab"]').click()
      assert.equal(gets, 0)
      if (session === sessions[1]) {
        assert.equal(items.length, 0)
        await page.getByText("You have no saved files.").waitFor()
      } else {
        const row = page.locator('[data-test="audioVisualizerListView"]').filter({ hasText: title })
        await row.waitFor()
        assert.equal(await row.count(), 1)
        await row.locator('[data-test="playButtonList"]').click()
        await row.locator(".mdi-pause").waitFor()
        await page.evaluate(() => {
          chrome.downloads.download = async ({ url, filename }) => {
            window.testDownload = {
              filename,
              bytes: Array.from(new Uint8Array(await (await fetch(url)).arrayBuffer())),
            }
            return 1
          }
        })
        await row.locator(".mdi-download").click()
        await page.waitForFunction(() => window.testDownload)
        const result = await page.evaluate(() => window.testDownload)
        assert.equal(result.filename, title)
        assert.ok(bytes.equals(Buffer.from(result.bytes)))
        assert.equal(gets, 2)
      }
      assert.equal(invalid, false)
    } finally {
      await browser.close()
    }
  }
  try {
    buildTest()
    await profile(sessions[0], true)
    await profile(sessions[0], false)
    await profile(sessions[1], false)
    console.log("Hosted Chromium checks passed. Synthetic WAV retained for review.")
  } finally {
    restoreBuild()
  }
}
