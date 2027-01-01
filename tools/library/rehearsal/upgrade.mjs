// Exercise the checked-in Web Store build and the candidate on one isolated Chromium profile.
// Browser DNS is blocked. Only the local fixture receives Storage requests.
import assert from "node:assert/strict"
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { execFileSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { chromium } from "playwright-core"
import { services } from "./services.mjs"
import { webmSrc } from "../../../src/tests/fixtures/webmSrc.js"
import { testTone } from "../hosted.mjs"
import { report } from "../inventory.mjs"
import { copy } from "../copy.mjs"
import { sha } from "./backup.mjs"
import { releaseInputs, verifyPackage } from "./package.mjs"
import { run } from "../../../supabase/functions/library/actions.mjs"

const old = "CHROME WEB STORE/V2/v2_1_2_27092024"
const release = process.argv.indexOf("--release")
const archive = release === -1 ? null : process.argv[release + 1]
if (release !== -1 && !archive?.endsWith(".zip")) throw Error("Expected --release <candidate.zip>")
const inputs = archive ? releaseInputs(process.env) : {
  target: "https://fixture.test",
  endpoint: "https://fixture.test/functions/v1/library",
  key: "fixture",
}
const { target, endpoint } = inputs
const root = await mkdtemp(join(tmpdir(), "samplewizard-upgrade-"))
const installed = join(root, "extension")
const profile = join(root, "profile")
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !/^(SUPABASE_|VITE_|R2_|LIBRARY_|CLOUDFLARE_)/.test(key),
  ),
)
const lab = await services()
let mode = "legacy"
let unavailable = false
let extension
const evidence = { synthetic: true, complete: false }
const policy = async (name) =>
  lab.db.unsafe(await readFile("tools/library/policies/" + name + ".sql", "utf8"))
try {
  const email = "upgrade@example.test"
  const [user] =
    await lab.db`insert into emails(user_email,settings) values (${email},'{}') returning user_id,settings`
  const token = await lab.sign({ email })
  const path = user.user_id + "/legacy.wav"
  const bytes = testTone()
  const seed = await lab.legacy(token, "/object/uploaded_files/" + path, {
    method: "POST",
    headers: { "Content-Type": "audio/wav" },
    body: bytes,
  })
  assert.equal(seed.status, 200)
  const exists = async () => {
    const result = await lab.legacy(lab.admin, "/object/authenticated/uploaded_files/" + path)
    return result.ok && Buffer.from(await result.arrayBuffer()).equals(bytes)
  }
  const legacy = JSON.parse(await readFile(old + "/manifest.json"))
  const candidate = join(root, "candidate")
  execFileSync("npm", ["run", "build", "--", "--outDir", candidate], {
    env: {
      ...env,
      VITE_SUPABASE_URL: target,
      VITE_LIBRARY_URL: endpoint,
      VITE_SUPABASE_ANON_KEY: inputs.key,
    },
    stdio: "pipe",
  })
  if (archive) {
    evidence.release = await verifyPackage(archive, candidate, inputs)
    // Exclude Vite's build-only index just as the store package does.
    await rm(join(candidate, ".vite"), { recursive: true, force: true })
    console.log("Release ZIP matches the clean build. All network traffic stays isolated.")
  }
  const next = JSON.parse(await readFile(candidate + "/manifest.json"))
  for (const key of [
    "permissions",
    "optional_permissions",
    "host_permissions",
    "optional_host_permissions",
    "commands",
  ])
    assert.deepEqual(next[key], legacy[key])
  assert.deepEqual(
    next.content_scripts.map((s) => s.matches),
    legacy.content_scripts.map((s) => s.matches),
  )
  assert.deepEqual(
    next.web_accessible_resources.map((r) => r.matches),
    legacy.web_accessible_resources.map((r) => r.matches),
  )
  evidence.from = legacy.version
  evidence.to = next.version
  evidence.permissionsUnchanged = true
  console.log("No additional permissions or host patterns", legacy.version, "to", next.version)
  await cp(old, installed, { recursive: true })
  for (const stage of ["old", "upgrade", "fresh"]) {
    const previous = stage === "old"
    if (stage === "upgrade") {
      await rename(installed, join(root, "previous"))
      await rename(candidate, installed)
    }
    const browser = await chromium.launchPersistentContext(
      stage === "fresh" ? join(root, "fresh") : profile,
      {
        env,
        channel: "chromium",
        headless: true,
        reducedMotion: "reduce",
        args: [
          "--disable-extensions-except=" + installed,
          "--load-extension=" + installed,
          "--host-resolver-rules=MAP * ~NOTFOUND",
          "--disable-background-networking",
        ],
      },
    )
    try {
      let mutations = 0
      await browser.route(/^https?:/, async (route) => {
        const req = route.request()
        const url = new URL(req.url())
        if (url.pathname === "/functions/v1/sign-jwt") return route.fulfill({ json: { token } })
        if (url.pathname === "/rest/v1/emails") return route.fulfill({ json: user })
        if (url.href === endpoint) {
          const input = req.postDataJSON()
          if (unavailable) return route.fulfill({ status: 503, json: {} })
          if (input.action === "mode") return route.fulfill({ json: { mode } })
          assert.equal(mode, "r2")
          assert.equal(input.owner, user.user_id)
          assert.ok(req.headers().authorization === "Bearer " + token)
          return route.fulfill({ json: await run(lab.context, user.user_id, input) })
        }
        if (url.origin === lab.destination) {
          const headers = {}
          for (const key of ["content-type", "if-none-match"])
            if (req.headers()[key]) headers[key] = req.headers()[key]
          const response = await fetch(url, {
            headers,
            method: req.method(),
            body: req.postDataBuffer() ?? undefined,
            redirect: "error",
          })
          return route.fulfill({
            status: response.status,
            contentType: response.headers.get("content-type") ?? "application/octet-stream",
            body: Buffer.from(await response.arrayBuffer()),
          })
        }
        if (!url.pathname.startsWith("/storage/v1/")) return route.abort()
        const tail = url.pathname.slice("/storage/v1".length) + url.search
        if (req.method() === "DELETE" || tail.startsWith("/object/uploaded_files/")) mutations++
        const headers = {}
        for (const key of ["content-type", "x-upsert", "range", "cache-control"])
          if (req.headers()[key]) headers[key] = req.headers()[key]
        const response = await lab.legacy(token, tail, {
          method: req.method(),
          headers,
          body: req.postDataBuffer() ?? undefined,
        })
        const body = Buffer.from(await response.arrayBuffer())
        return route.fulfill({
          status: response.status,
          body,
          contentType: response.headers.get("content-type") ?? "application/json",
        })
      })
      const worker = browser.serviceWorkers()[0] ?? (await browser.waitForEvent("serviceworker"))
      const origin = worker.url().split("/").slice(0, 3).join("/")
      if (previous) extension = origin
      assert.equal(origin, extension)
      const page = await browser.newPage()
      page.setDefaultTimeout(25000)
      await page.goto(origin + "/index.html")
      assert.equal(
        await page.evaluate(() => chrome.runtime.getManifest().version),
        previous ? legacy.version : next.version,
      )
      if (previous)
        await page.evaluate(
          (recording) =>
            chrome.storage.local.set({
              new_recording: { recording, tabName: "upgrade" },
              samplewizard_jwt: null,
            }),
          webmSrc,
        )
      const local = await page.evaluate(() =>
        chrome.storage.local.get(["new_recording", "samplewizard_jwt"]),
      )
      if (stage === "fresh") assert.ok(!local.new_recording && !local.samplewizard_jwt)
      else assert.ok(local.new_recording.recording === webmSrc)
      if (stage === "upgrade") assert.ok(local.samplewizard_jwt === token)
      const login = async () => {
        await page.reload()
        if (stage === "fresh") await page.locator('[data-test="recordButton"]').waitFor()
        else
          await page
            .getByText(/active subscription/)
            .first()
            .waitFor()
        await worker.evaluate(
          (email) =>
            chrome.runtime
              .sendMessage({ type: "set-user-data", data: { email, paid: true } })
              .catch(() => {}),
          email,
        )
      }
      const library = () => page.getByRole("tab", { name: /library/i }).click()
      const record = () => page.getByRole("tab", { name: /record/i }).click()
      const save = async () => {
        const button = page.getByRole("button", { name: /Save to library/i })
        await button.waitFor()
        await button.click()
      }
      const item = page
        .locator('[data-test="audioVisualizerListView"]')
        .filter({ hasText: "legacy.wav" })
      const erase = () => item.locator(".mdi-trash-can").click()
      await login()
      await library()
      if (stage === "fresh") {
        await page.getByText("after.wav", { exact: true }).waitFor()
        const rows = page.locator('[data-test="audioVisualizerListView"]')
        assert.equal(await rows.count(), 1)
        await rows.locator('[data-test="playButtonList"]').click()
        await rows.locator(".mdi-pause").waitFor()
        assert.equal(mutations, 0)
        evidence.secondProfile = true
        console.log("An independent profile played the WebM and saw no deleted recording.")
        continue
      }
      await item.waitFor()
      await policy("freeze")
      const deletion = page.waitForResponse((r) => r.request().method() === "DELETE")
      await erase()
      const result = await deletion
      assert.equal(result.status(), 200)
      assert.deepEqual(await result.json(), [])
      assert.ok(await exists())
      if (previous) {
        await item.waitFor({ state: "hidden" })
        evidence.legacyDeleteHidden = true
        console.log("Old build hides rejected delete, source bytes intact")
        await login()
        await save()
        await page.getByText(/Upload failed/).waitFor()
        assert.equal(mutations, 2)
        evidence.legacySaveRejected = true
        await policy("reopen")
      } else {
        await page.getByText("Could not confirm deletion. Please retry.").waitFor()
        assert.ok(await item.isVisible())
        mode = "frozen"
        await record()
        await save()
        await page
          .getByText(/Library unavailable/)
          .first()
          .waitFor()
        assert.equal(mutations, 1)
        await page.evaluate(() => {
          chrome.downloads.download = async ({ url }) => {
            const bytes = await (await fetch(url)).arrayBuffer()
            window.wav = new TextDecoder().decode(bytes.slice(0, 4))
            return 1
          }
        })
        await page.locator('[data-test="downloadFileBtn"]').click()
        await page.waitForFunction(() => window.wav === "RIFF")
        assert.ok(await exists())
        mode = "legacy"
        await policy("reopen")
        unavailable = true
        await login()
        await library()
        await page
          .getByText(/Library unavailable/)
          .first()
          .waitFor()
        unavailable = false
        await page.getByRole("button", { name: "Retry", exact: true }).click()
        await item.waitFor()
        await erase()
        await item.waitFor({ state: "hidden" })
        assert.ok(!(await exists()))
        await record()
        await save()
        await page.getByText("Saved to library!", { exact: true }).waitFor()
        await library()
        await page.getByText("upgrade.wav", { exact: true }).waitFor()
        console.log(
          "Upgrade kept the recording and session. Rejected delete visible, frozen download, outage retry, legacy rollback passed.",
        )
        mode = "frozen"
        await policy("freeze")
        for (const verifyOnly of [false, true]) {
          const log = {}
          await copy({
            ...lab.context,
            download: lab.download,
            snapshot: () => lab.scan(),
            final: !verifyOnly,
            verifyOnly,
            log,
          })
          assert.ok(log.complete)
          assert.equal(log.verified.length, 1)
        }
        const imported = page
          .locator('[data-test="audioVisualizerListView"]')
          .filter({ hasText: "upgrade.wav" })
        const source = await lab.download({ name: user.user_id + "/upgrade.wav" })
        await policy("retire")
        mode = "r2"
        const legacyMutations = mutations
        // The open popup still holds old file IDs. A delete must not cross providers.
        await imported.locator(".mdi-trash-can").click()
        await page.getByText("Could not confirm deletion. Please retry.").waitFor()
        assert.equal(mutations, legacyMutations)
        await page.evaluate(
          (recording) =>
            chrome.storage.local.set({ new_recording: { recording, tabName: "after" } }),
          webmSrc,
        )
        await login()
        await library()
        await imported.waitFor()
        await page.evaluate(() => {
          chrome.downloads.download = async ({ url }) => {
            window.exportBytes = Array.from(new Uint8Array(await (await fetch(url)).arrayBuffer()))
            return 1
          }
        })
        await imported.locator(".mdi-download").click()
        await page.waitForFunction(() => window.exportBytes?.length)
        assert.ok(Buffer.from(await page.evaluate(() => window.exportBytes)).equals(source))
        await record()
        assert.equal(await page.getByPlaceholder("Sample name").inputValue(), "after")
        // Wait for persistence even if the short-lived notification disappears between frames.
        const [confirmation] = await Promise.all([
          page.waitForResponse(
            (r) => r.url() === endpoint && r.request().postDataJSON().action === "finish",
          ),
          save(),
        ])
        assert.ok(confirmation.ok())
        assert.equal((await confirmation.json()).item.name, "after.wav")
        await library()
        const fresh = page.getByText("after.wav", { exact: true })
        await fresh.waitFor()
        const saved = (await run(lab.context, user.user_id, { action: "list" })).items.find(
          (item) => item.name === "after.wav",
        )
        assert.equal(saved.format, "webm")
        const { url } = await run(lab.context, user.user_id, { action: "read", id: saved.id })
        assert.ok(
          Buffer.from(await (await fetch(url)).arrayBuffer()).equals(
            Buffer.from(webmSrc.split(",")[1], "base64"),
          ),
        )
        await imported.locator(".mdi-trash-can").click()
        await imported.waitFor({ state: "hidden" })
        mode = "frozen"
        await login()
        await library()
        await page
          .getByText(/Library unavailable/)
          .first()
          .waitFor()
        mode = "r2"
        await page.getByRole("button", { name: "Retry", exact: true }).click()
        await fresh.waitFor()
        assert.equal(await imported.count(), 0)
        assert.equal(mutations, legacyMutations)
        assert.ok((await lab.download({ name: user.user_id + "/upgrade.wav" })).equals(source))
        evidence.importExportAndRecovery = true
        console.log(
          "The upgraded popup exported the exact imported WAV, saved a new WebM and kept the deletion across recovery.",
        )
      }
    } finally {
      await browser.close()
    }
  }
  if (!archive && process.argv.includes("--report")) {
    const filename = "samplewizard-" + next.version + "-rc.1-test.zip"
    const zip = join(root, filename)
    execFileSync("zip", ["-q", "-r", zip, "."], { cwd: installed })
    const data = await readFile(zip)
    const bundle = execFileSync("unzip", ["-p", zip, "*.js"], { maxBuffer: 16e6 }).toString()
    assert.ok(bundle.includes(endpoint))
    assert.ok(
      !/https:\/\/[a-z0-9]+\.supabase\.co\b|SUPABASE_SERVICE_ROLE_KEY|R2_SECRET_ACCESS_KEY|LIBRARY_DATABASE_URL/i.test(
        bundle,
      ),
    )
    await mkdir("release-candidate.local", { recursive: true, mode: 0o700 })
    evidence.archive = join("release-candidate.local", filename)
    evidence.sha256 = sha(data)
    await writeFile(evidence.archive, data, { mode: 0o600 })
  }
  evidence.complete = true
} finally {
  await lab.close()
  await rm(root, { recursive: true, force: true })
  if (process.argv.includes("--report"))
    await report("upgrade-" + Date.now() + ".private.json", evidence)
}
