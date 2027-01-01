// Exercise the packaged Vue popup in an isolated Chromium profile. All HTTPS is intercepted.
import { chromium } from "playwright-core"
import { resolve } from "node:path"
import { execFileSync } from "node:child_process"
import { setTimeout as wait } from "node:timers/promises"
import assert from "node:assert/strict"
import { webmSrc } from "../../src/tests/fixtures/webmSrc.js"
import { fixture } from "./db.mjs"
import { postgrestFixture } from "./postgrest.mjs"
import { copy } from "./copy.mjs"
import { testTone } from "./hosted.mjs"
import { run } from "../../supabase/functions/library/actions.mjs"
import { access, subject } from "../../supabase/functions/library/session.mjs"

const dir = resolve("dist-ssr")
const endpoint = "https://fixture.test/library"
execFileSync("npm", ["run", "build", "--", "--outDir", dir], {
  env: { ...process.env, VITE_SUPABASE_URL: "https://fixture.test", VITE_LIBRARY_URL: endpoint, VITE_SUPABASE_ANON_KEY: "fixture" },
})
const browser = await chromium.launchPersistentContext("", {
  env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(R2_|LIBRARY_|SUPABASE_)/.test(name))),
  channel: "chromium",
  headless: true,
  args: ["--disable-extensions-except=" + dir, "--load-extension=" + dir],
})
let ctx
try {
  ctx = await (process.argv.includes("--postgres") ? postgrestFixture() : fixture())
  const worker = browser.serviceWorkers()[0] ?? (await browser.waitForEvent("serviceworker"))
  const origin = worker.url().split("/").slice(0, 3).join("/")
  let [owner] = ctx.owners
  const accounts = new Map(ctx.owners.map((id, i) => [id, ["one@example.test", "two@example.test"][i]]))
  const tokens = new Map([...accounts.values()].map((email, i) => ["Bearer fixture." + i + ".token", email]))
  const identify = ctx.identify ?? ((authorization) =>
    subject(authorization, { SUPABASE_URL: "https://fixture.test" }, async (_, init) => {
      const email = tokens.get(init.headers.Authorization)
      return email ? Response.json(email) : new Response(null, { status: 401 })
    }))
  const objects = new Map()
  let reads = 0
  let signedReads = 0
  let interruptRead = false
  let interruptList = false
  let interruptDelete = true
  let failBeforeFinish = true
  const putAttempts = []
  let mode = "r2"
  let failed = false
  let interrupt = true
  let expected = Buffer.from(webmSrc.split(",")[1], "base64")
  ctx.storage = {
    sign: async (key, upload) => {
      if (!upload) signedReads++
      return "https://bucket.test/" + key
    },
    verify: async (row) =>
      row.bytes === objects.get(row.object_key)?.length && ["webm", "wav"].includes(row.format),
  }
  await browser.route(/^https?:/, async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.pathname.endsWith("/sign-jwt")) {
      const email = request.postDataJSON().email
      if (ctx.token) return route.fulfill({ json: { token: await ctx.token(email) } })
      const entry = [...tokens].find(([, account]) => account === email)
      return route.fulfill({ json: { token: entry[0].slice("Bearer ".length) } })
    }
    if (url.pathname.endsWith("/rest/v1/emails")) {
      const entry = [...accounts].find(([, email]) => url.searchParams.get("user_email") === "eq." + email)
      assert.ok(entry)
      return route.fulfill({ json: { user_id: entry[0], settings: {} } })
    }
    if (url.pathname.endsWith("/object/list/uploaded_files"))
      return route.fulfill({json: []})
    if (url.href === endpoint) {
      const input = request.postDataJSON()
      if (input.action === "mode") return route.fulfill({ json: { mode } })
      if (input.action === "list" && interruptList) {
        interruptList = false
        return route.fulfill({ status: 503, json: { error: "Interrupted list" } })
      }
      if (input.action === "finish" && failBeforeFinish) {
        failBeforeFinish = false
        return route.fulfill({ status: 503, json: { error: "Confirmation unavailable" } })
      }
      if (input.action === "delete" && interruptDelete) {
        interruptDelete = false
        return route.fulfill({ status: 503, json: { error: "Interrupted delete" } })
      }
      try {
        const email = await identify(request.headers().authorization)
        const account = await access(ctx.query, email, 60)
        if (input.owner !== account) return route.fulfill({ status: 403, json: {} })
        const result = await run(ctx, account, input)
        if (input.action === "finish" && interrupt) {
          interrupt = false
          return route.fulfill({ status: 503, json: { error: "Interrupted" } })
        }
        return await route.fulfill({ json: result })
      } catch (e) {
        if (!e.status) throw e
        return route.fulfill({ status: e.status || 500, json: { error: e.message } })
      }
    }
    if (url.hostname === "bucket.test") {
      const key = url.pathname.slice(1)
      if (request.method() === "PUT") {
        const data = request.postDataBuffer()
        assert.equal(request.headers()["if-none-match"], "*")
        assert.deepEqual(data, expected)
        putAttempts.push(key)
        if (putAttempts.length === 1) return route.fulfill({ status: 403 })
        if (objects.has(key)) return route.fulfill({ status: 412 })
        objects.set(key, data)
        return route.fulfill({ status: 200, body: "" })
      }
      reads++
      if (reads === 1) return route.fulfill({ status: 403 })
      if (interruptRead) {
        interruptRead = false
        return route.abort("connectionreset")
      }
      return route.fulfill({ contentType: objects.get(key)[0] === 82 ? "audio/wav" : "audio/webm", body: objects.get(key) })
    }
    return route.abort()
  })
  await worker.evaluate(
    (recording) => chrome.storage.local.set({ new_recording: { recording, tabName: "sample" } }),
    webmSrc,
  )
  const page = await browser.newPage()
  page.setDefaultTimeout(6000)
  page.on("pageerror", (err) => {
    failed = true
    console.error(err.message)
  })
  const at = (name) => page.locator('[data-test="' + name + '"]').first()
  await page.goto(origin + "/index.html")
  await at("downloadFileBtn").waitFor()
  await page
    .getByText(/active subscription/)
    .first()
    .waitFor()
  // The free popup retains access to the original capture without a Library session.
  await page.evaluate(() => {
    chrome.downloads.download = async ({ url, filename }) => {
      const data = await (await fetch(url)).arrayBuffer()
      const context = new AudioContext()
      const audio = await context.decodeAudioData(data.slice())
      window.original = {
        filename, channels: audio.numberOfChannels, duration: audio.duration, bytes: [...new Uint8Array(data)],
      }
      await context.close()
      return 1
    }
  })
  await at("downloadFileBtn").click()
  await page.waitForFunction(() => window.original)
  const original = await page.evaluate(() => window.original)
  assert.equal(original.filename, "sample.WEBM")
  assert.deepEqual(Buffer.from(original.bytes), expected)
  const login = () =>
    worker.evaluate((email) =>
      chrome.runtime
        .sendMessage({ type: "set-user-data", data: { paid: true, email } })
        .catch(() => {}),
      accounts.get(owner),
    )
  const listing = page.waitForResponse(
    (r) => r.url() === endpoint && r.request().postDataJSON().action === "list",
  )
  await login()
  await listing
  await page.getByText("Save to library", { exact: true }).click()
  await page.getByText("Recording too large. Download locally.").waitFor()
  ctx.limits = { file: 100000, owner: 200000, total: 300000, save: true }
  await page.getByText("Save to library", { exact: true }).click()
  await page.getByText("Confirmation unavailable", { exact: true }).waitFor()
  assert.equal(putAttempts.length, 2)
  assert.equal(objects.size, 1)
  assert.equal((await run(ctx, owner, { action: "list" })).items.length, 0)
  // Reopen after the object arrived, before confirmation. The persisted request ID
  // must lead back to the first upload, even when its conditional PUT returns 412.
  await page.reload()
  await page.getByText(/active subscription/).first().waitFor()
  const reopen = page.waitForResponse(
    (r) => r.url() === endpoint && r.request().postDataJSON().action === "list",
  )
  await login()
  await reopen
  await page.getByText("Save to library", { exact: true }).click()
  await page.getByText("Interrupted", { exact: true }).waitFor()
  await page.getByText("Save to library", { exact: true }).click()
  await page.getByText("Saved to library!", { exact: true }).waitFor()
  assert.equal(putAttempts.length, 3)
  assert.equal(new Set(putAttempts).size, 1)
  await page.getByText("Save to library", { exact: true }).click()
  await page.getByText("A file with that name already exists.", { exact: true }).waitFor()
  ctx.limits.save = false
  await page.getByText("Save to library", { exact: true }).click()
  await page.getByText("Cloud saves are paused. Download locally.", { exact: true }).waitFor()
  await at("libraryTab").click()
  await at("sampleTitle").waitFor()
  assert.equal(reads, 0)
  assert.equal(objects.size, 1)
  assert.equal(await page.locator('[data-test="sampleTitle"]').count(), 1)
  if (process.argv.includes("--idle")) {
    console.log("Waiting past the 60-second read URL lifetime before playback")
    await wait(61_000)
  }
  assert.equal(signedReads, 0)
  await at("playButtonList").click()
  await page.locator(".mdi-pause").first().waitFor()
  assert.equal(reads, 2)
  assert.equal(signedReads, 2)
  await page.evaluate(() => {
    chrome.downloads.download = async ({ url, filename }) => {
      const data = await (await fetch(url)).arrayBuffer()
      const context = new AudioContext()
      const audio = await context.decodeAudioData(data.slice())
      window.exported = {
        filename,
        header: String.fromCharCode(...new Uint8Array(data, 0, 4)),
        channels: audio.numberOfChannels,
        duration: audio.duration,
        bytes: Array.from(new Uint8Array(data)),
      }
      await context.close()
      return 1
    }
  })
  await page.locator(".mdi-download").last().click()
  await page.waitForFunction(() => window.exported)
  const exported = await page.evaluate(() => window.exported)
  assert.equal(exported.filename, "sample.wav")
  assert.equal(exported.header, "RIFF")
  assert.equal(exported.channels, original.channels)
  assert.ok(exported.duration > 0 && Math.abs(exported.duration - original.duration) < 0.001)
  await page.locator(".mdi-trash-can").last().click()
  await page.getByText("Could not confirm deletion. Please retry.").waitFor()
  assert.equal(await page.locator('[data-test="sampleTitle"]').count(), 1)
  assert.equal((await run(ctx, owner, { action: "list" })).items.length, 1)
  await page.locator(".mdi-trash-can").last().click()
  await page.getByText("You have no saved files.").waitFor()
  // Auto-trim supplies a WAV. Reopen the popup and verify byte-exact export.
  expected = Buffer.from(exported.bytes)
  ctx.limits = { file: 10000000, owner: 20000000, total: 30000000, save: true }
  await worker.evaluate(
    (recording) => chrome.storage.local.set({ new_recording: { recording, tabName: "trim" } }),
    "data:audio/wav;base64," + expected.toString("base64"),
  )
  await page.reload()
  await page.getByText(/active subscription/).first().waitFor()
  const ready = page.waitForResponse(
    (r) => r.url() === endpoint && r.request().postDataJSON().action === "list",
  )
  await login()
  await ready
  await page.getByText("Save to library", { exact: true }).click()
  await page.getByText("Saved to library!", { exact: true }).waitFor()
  await at("libraryTab").click()
  await page.getByText("trim.wav").waitFor()
  await page.evaluate(() => {
    chrome.downloads.download = async ({ url }) => {
      window.bytes = Array.from(new Uint8Array(await (await fetch(url)).arrayBuffer()))
      return 1
    }
  })
  await page.locator(".mdi-download").last().click()
  await page.waitForFunction(() => window.bytes)
  assert.deepEqual(Buffer.from(await page.evaluate(()=>window.bytes)), expected)

  // Copy two accounts through the migration adapter. Both have a seed-1.wav,
  // with different bytes. The first account has 50 tied timestamps plus trim.wav.
  const tones = [testTone(), testTone()]
  tones[1].writeInt16LE(100, 44)
  const items = Array.from({ length: 51 }, (_, i) => {
    const owner = ctx.owners[i === 50 ? 1 : 0]
    const base = "seed-" + ((i % 50) + 1)
    return {
      owner, base, id: String(i), name: owner + "/" + base + ".wav",
      created_at: "2020-01-01T00:00:00Z", updated_at: "2020-01-01T00:00:00Z",
      format: "wav", bytes: tones[0].length,
    }
  })
  let copied = 0
  const importFixture = {
    bucket: ctx.bucket, transaction: ctx.importTransaction ?? ctx.transaction,
    snapshot: async () => ({ items, problems: [] }),
    download: async row => tones[ctx.owners.indexOf(row.owner)],
    storage: {
      request: async (key, init) => {
        if (init.method === "PUT") {
          assert.equal(init.headers["If-None-Match"], "*")
          assert.ok(!objects.has(key))
          objects.set(key, Buffer.from(init.body))
          copied++
          return new Response()
        }
        assert.equal(init.method, "GET")
        return objects.has(key)
          ? new Response(objects.get(key), { headers: { "content-type": "audio/wav" } })
          : new Response(null, { status: 404 })
      },
    },
  }
  for (const verifyOnly of [false, true]) {
    const log = { verified: [], stale: [] }
    await copy({ ...importFixture, verifyOnly, log })
    assert.equal(log.complete, true)
    assert.equal(log.verified.length, 51)
    assert.equal(copied, 51)
  }
  const seed = await ctx.query(
    "select file_id,filename from files where r2_source is not null and uploaded_by=$1 order by file_id desc",
    [owner],
  )
  assert.equal(seed.length, 50)
  const beforeListing = reads
  const titles = page.locator('[data-test="sampleTitle"]')
  const expectedNames = ["trim.wav", ...seed.map(r => r.filename)]
  const checkPages = async () => {
    await at("loadMoreBtn").waitFor()
    await page.waitForFunction(() => document.querySelectorAll('[data-test="sampleTitle"]').length === 50)
    assert.deepEqual(await titles.allTextContents(), expectedNames.slice(0, 50))
    await at("loadMoreBtn").click()
    await at("loadMoreBtn").waitFor({ state: "hidden" })
    assert.deepEqual(await titles.allTextContents(), expectedNames)
    assert.equal(reads, beforeListing)
  }
  interruptList = true
  await login()
  await page.getByText(/Library unavailable/).first().waitFor()
  assert.equal(await page.getByText("You have no saved files.").count(), 0)
  await page.getByRole("button", { name: "Retry", exact: true }).click()
  await checkPages()
  await login()
  await checkPages()
  await ctx.checkVisibility?.(52)

  // Observe the real WaveSurfer media element while exercising its controls.
  await page.evaluate(() => {
    const play = HTMLMediaElement.prototype.play
    HTMLMediaElement.prototype.play = function () {
      window.activeAudio = this
      return play.call(this)
    }
  })
  const firstRow = at("audioVisualizerListView")
  const play = firstRow.locator('[data-test="playButtonList"]')
  const error = page.getByText("Playback failed. Please retry.")
  interruptRead = true
  await play.click()
  await error.waitFor()
  await play.click()
  await firstRow.locator(".mdi-pause").waitFor()
  await error.waitFor({ state: "hidden" })
  await play.click()
  const wave = firstRow.locator('[data-test="waveform"]')
  const bounds = await wave.boundingBox()
  await wave.click({ position: { x: bounds.width / 2, y: bounds.height / 2 } })
  await page.waitForFunction(() => Math.abs(window.activeAudio.currentTime / window.activeAudio.duration - 0.5) < 0.05)
  assert.equal(reads, beforeListing + 2)
  const checkImportedDownload = async (bytes) => {
    await page.evaluate(() => { window.bytes = null })
    const item = page.locator('[data-test="audioVisualizerListView"]').filter({hasText:"seed-1.wav"})
    await item.locator(".mdi-download").click()
    await page.waitForFunction(() => window.bytes)
    assert.deepEqual(Buffer.from(await page.evaluate(() => window.bytes)), bytes)
  }
  await checkImportedDownload(tones[0])
  owner = ctx.owners[1]
  const secondAccount = page.waitForResponse((response) => {
    if (response.url() !== endpoint) return false
    const request = response.request().postDataJSON()
    return request.action === "list" && request.owner === ctx.owners[1] && response.ok()
  })
  await login()
  const secondList = await secondAccount
  await page.getByText("seed-1.wav", {exact:true}).waitFor()
  assert.deepEqual(await titles.allTextContents(), ["seed-1.wav"])
  await checkImportedDownload(tones[1])
  await page.waitForFunction(() => window.activeAudio.paused && !window.activeAudio.getAttribute("src"))
  const secondEmail = await identify(secondList.request().headers().authorization)
  const secondOwner = await access(ctx.query, secondEmail, 60)
  assert.equal(secondOwner, ctx.owners[1])
  const beforeDenied = signedReads
  await assert.rejects(run(ctx, secondOwner, { action: "read", id: String(seed[0].file_id) }), { status: 404 })
  assert.equal(signedReads, beforeDenied)
  owner = ctx.owners[0]
  await login()
  await page.getByText("trim.wav").waitFor()
  mode = "frozen"
  await login()
  await page
    .getByText(/Library unavailable/)
    .first()
    .waitFor()
  mode = "legacy"
  const legacy = page.waitForRequest((r) => r.url().includes("/object/list/uploaded_files"))
  await login()
  await legacy
  await page.getByText("You have no saved files.").waitFor()
  assert.equal(failed, false)
  console.log(
    "Chromium popup passed: free, paid, save, 51-item refresh, list and playback retry, expired URL, seek, WAV export, delete, WAV passthrough, account switch, media release, freeze, legacy rollback",
  )
} finally {
  await browser.close()
  await ctx?.db.close()
}
