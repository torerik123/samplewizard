// Isolated hosted rehearsal. Only the public project key and an example.test
// user's own temporary session may enter the browser. Do not intercept requests.
import assert from "node:assert/strict"
import { chromium } from "playwright-core"
import { hostedTarget } from "../hosted.mjs"

export async function syntheticWebM() {
  const browser = await chromium.launch({
    channel: "chromium",
    headless: true,
    args: ["--autoplay-policy=no-user-gesture-required", "--host-resolver-rules=MAP * ~NOTFOUND"],
  })
  try {
    const page = await browser.newPage()
    const raw = await page.evaluate(async () => {
      const audio = new AudioContext({ sampleRate: 48000 })
      const dest = audio.createMediaStreamDestination()
      const gain = audio.createGain()
      gain.gain.value = 0.02
      const tone = audio.createOscillator()
      tone.frequency.value = 523
      tone.connect(gain).connect(dest)
      const encoder = new MediaRecorder(dest.stream, { mimeType: "audio/webm;codecs=opus" })
      const chunks = []
      encoder.ondataavailable = (event) => chunks.push(event.data)
      const done = new Promise((resolve, reject) => {
        encoder.onstop = resolve
        encoder.onerror = reject
      })
      tone.onended = () => encoder.stop()
      await audio.resume()
      encoder.start()
      tone.start()
      tone.stop(audio.currentTime + 1.5)
      await done
      await audio.close()
      return Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()))
    })
    const result = Buffer.from(raw)
    assert.equal(result.toString("hex", 0, 4), "1a45dfa3")
    assert.ok(result.length > 1000 && result.length < 100000)
    return result
  } finally {
    await browser.close()
  }
}

// files is the exact expected list for this account, including the expected
// original bytes for each WAV. Only an explicitly requested synthetic WebM is saved.
export async function hostedPopup(target, { mode, user, files, webm, name, save = false }) {
  const { origin, bucket, sessions } = target
  const { endpoint, dir, cleanEnv, buildTest, restoreBuild } = hostedTarget(target)
  assert.ok(["legacy", "frozen", "r2"].includes(mode))
  assert.ok(user === 0 || user === 1)
  assert.ok(!save || mode === "r2")
  assert.match(name, /^drill-[a-f0-9]{12}$/)
  assert.equal(webm.toString("hex", 0, 4), "1a45dfa3")
  const session = sessions[user]
  const title = name + ".wav"
  try {
    buildTest()
    const browser = await chromium.launchPersistentContext("", {
      env: cleanEnv,
      channel: "chromium",
      headless: true,
      reducedMotion: "reduce",
      args: [
        "--disable-extensions-except=" + dir,
        "--load-extension=" + dir,
        "--host-resolver-rules=MAP extensionpay.com ~NOTFOUND, MAP *.extensionpay.com ~NOTFOUND",
      ],
    })
    try {
      const worker = browser.serviceWorkers()[0] ?? (await browser.waitForEvent("serviceworker"))
      assert.ok(worker.url().startsWith(origin + "/"))
      const page = await browser.newPage()
      page.setDefaultTimeout(30000)
      await page.goto(origin + "/index.html")
      await page.evaluate((input) => chrome.storage.local.set(input), {
        new_recording: {
          recording: "data:audio/webm;base64," + webm.toString("base64"),
          tabName: name,
        },
        samplewizard_jwt: session.token,
      })
      let reads = 0,
        writes = 0,
        unexpected = false
      page.on("response", (r) => {
        const u = new URL(r.url())
        if (!u.hostname.endsWith(".r2.cloudflarestorage.com")) return
        if (!u.pathname.startsWith("/" + bucket + "/")) unexpected = true
        if (r.request().method() === "GET") reads++
        if (r.request().method() === "PUT") writes++
      })
      await page.reload()
      await page
        .getByText(/active subscription/)
        .first()
        .waitFor()
      await page.evaluate(() => {
        chrome.downloads.download = async ({ url, filename }) => {
          const response = await fetch(url)
          if (!response.ok) throw Error("Download failed")
          window.downloaded = {
            filename,
            bytes: Array.from(new Uint8Array(await response.arrayBuffer())),
          }
          return 1
        }
      })
      const exported = async (button) => {
        await page.evaluate(() => {
          window.downloaded = null
        })
        await button.click()
        await page.waitForFunction(() => window.downloaded)
        const { filename, bytes } = await page.evaluate(() => window.downloaded)
        return { filename, bytes: Buffer.from(bytes) }
      }
      const downloadLocal = () => exported(page.locator('[data-test="downloadFileBtn"]'))
      const free = await downloadLocal()
      assert.ok(free.bytes.equals(webm) && free.filename === name + ".WEBM")
      const onAction = (action) =>
        page.waitForResponse(
          (r) =>
            r.url() === endpoint &&
            r.request().method() === "POST" &&
            r.request().postDataJSON().action === action,
        )
      const [state] = await Promise.all([
        onAction("mode"),
        worker.evaluate(
          (email) =>
            chrome.runtime
              .sendMessage({
                type: "set-user-data",
                data: { paid: true, email },
              })
              .catch(() => {}),
          session.email,
        ),
      ])
      assert.ok(state.ok() && (await state.json()).mode === mode)
      const library = () => page.locator('[data-test="libraryTab"]').click()
      const record = () => page.getByRole("tab", { name: /record/i }).click()
      const saveButton = page.getByRole("button", { name: /save to library/i })
      await library()
      if (mode === "frozen") {
        await page
          .getByText(/Library unavailable/)
          .first()
          .waitFor()
        await record()
        await saveButton.click()
        await page
          .getByText("Library unavailable. Download locally or try again later.", { exact: true })
          .waitFor()
        const local = await downloadLocal()
        assert.equal(local.bytes.toString("ascii", 0, 4), "RIFF")
        assert.equal(writes + reads, 0)
        return { frozen: true, localDownloads: true }
      }
      const rows = page.locator('[data-test="audioVisualizerListView"]')
      const expectList = async (names) => {
        if (!names.length) await page.getByText("You have no saved files.").waitFor()
        else await rows.nth(names.length - 1).waitFor()
        assert.deepEqual(
          (await rows.locator('[data-test="sampleTitle"]').allTextContents())
            .map((n) => n.trim())
            .sort(),
          [...names].sort(),
        )
      }
      const names = files.map((file) => file.name)
      await expectList(names)
      assert.equal(reads, 0)
      if (save && !names.includes(title)) {
        await record()
        const [confirmation] = await Promise.all([onAction("finish"), saveButton.click()])
        assert.ok(confirmation.ok() && (await confirmation.json()).item.name === title)
        assert.equal(writes, 1)
        names.push(title)
        await library()
        await expectList(names)
      } else assert.equal(writes, 0)
      for (const filename of names) {
        const row = rows.filter({ hasText: filename })
        await row.locator('[data-test="playButtonList"]').click()
        await row.locator(".mdi-pause").waitFor()
        const download = await exported(row.locator(".mdi-download"))
        assert.equal(download.filename, filename)
        if (filename === title) {
          assert.equal(download.bytes.toString("ascii", 0, 4), "RIFF")
          assert.equal(download.bytes.toString("ascii", 8, 12), "WAVE")
          const seconds = (download.bytes.length - 44) / download.bytes.readUInt32LE(28)
          assert.ok(seconds > 1 && seconds < 2.5)
        } else assert.ok(download.bytes.equals(files.find((file) => file.name === filename).bytes))
      }
      assert.ok(!unexpected)
      assert.equal(reads, mode === "r2" ? 2 * names.length : 0)
      return { mode, played: names.length, exported: names.length, reads, writes }
    } finally {
      await browser.close()
    }
  } finally {
    restoreBuild()
  }
}
