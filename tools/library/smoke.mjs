// Local-only harness. Sign one throwaway key outside the packaged extension.
import { chromium } from "playwright-core"
import { resolve } from "node:path"
import { bucket } from "../../supabase/functions/library/r2.mjs"
import assert from "node:assert/strict"

const dir = resolve("dist")
const browser = await chromium.launchPersistentContext("", {
  env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("R2_"))),
  channel: "chromium",
  headless: true,
  args: ["--disable-extensions-except=" + dir, "--load-extension=" + dir],
})
try {
  const worker = browser.serviceWorkers()[0] ?? (await browser.waitForEvent("serviceworker"))
  const origin = worker.url().split("/").slice(0, 3).join("/")
  console.log("Test origin", origin)
  if (process.argv.includes("--origin")) process.exitCode = 0
  else {
    if (!process.env.R2_BUCKET?.split("-").includes("test"))
      throw Error("Use an isolated bucket with a separate 'test' name segment")
    const storage = bucket(process.env)
    const key = "smoke/" + crypto.randomUUID()
    console.log("Synthetic test object for later cleanup", key)
    const page = await browser.newPage()
    // Leave routing off so Chromium performs the real CORS preflight.
    await page.goto(origin + "/index.html")
    const getUrl = await storage.sign(key)
    const checks = await page.evaluate(
      async ([put, get]) => {
        const bytes = new Uint8Array(844)
        const view = new DataView(bytes.buffer)
        for (const [pos, label] of [
          [0, "RIFF"],
          [8, "WAVEfmt "],
          [36, "data"],
        ])
          bytes.set(new TextEncoder().encode(label), pos)
        for (const [pos, value] of [
          [4, 836],
          [16, 16],
          [24, 8000],
          [28, 16000],
          [40, 800],
        ])
          view.setUint32(pos, value, true)
        for (const [pos, value] of [
          [20, 1],
          [22, 1],
          [32, 2],
          [34, 16],
        ])
          view.setUint16(pos, value, true)
        const send = () =>
          fetch(put, {
            method: "PUT",
            headers: { "If-None-Match": "*", "Content-Type": "audio/wav" },
            body: new Blob([bytes]),
          })
        const sent = await send()
        const replay = await send()
        const read = await fetch(get)
        const saved = new Uint8Array(await read.arrayBuffer())
        const audio = await new AudioContext().decodeAudioData(saved.slice().buffer)
        return [
          sent.ok,
          replay.status === 412,
          read.ok,
          saved.length === bytes.length && saved.every((n, i) => n === bytes[i]),
          audio.duration > 0,
        ]
      },
      [await storage.sign(key, { format: "wav", bytes: 844 }), getUrl],
    )
    assert.deepEqual(checks, Array(5).fill(true))
    // CORS can hide error responses from the browser. Inspect denials directly.
    const unsigned = await fetch(getUrl.split("?")[0], { redirect: "error" })
    if (unsigned.status === 400) {
      const error = await unsigned.text()
      assert.ok(
        error.includes("<Code>InvalidArgument</Code>") &&
          error.includes("<Message>Authorization</Message>"),
      )
    } else {
      assert.ok([401, 403].includes(unsigned.status))
    }
    const expired = await fetch(await storage.sign(key, null, "20200101T000000Z"), {
      redirect: "error",
    })
    assert.ok([401, 403].includes(expired.status))
    assert.ok(await storage.verify({ object_key: key, bytes: 844, format: "wav" }))
    console.log("Private bucket checks passed. Test artifact retained for authorized cleanup.", key)
  }
} finally {
  await browser.close()
}
