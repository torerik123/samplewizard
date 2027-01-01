// @vitest-environment node
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { releaseInputs, verifyPackage } from "./rehearsal/package.mjs"

const ref = "a".repeat(20)
const target = "https://" + ref + ".supabase.co"
const token = (role) => "eyJ0." + Buffer.from(JSON.stringify({ ref, role })).toString("base64url") + ".test"
const env = { VITE_SUPABASE_URL: target, VITE_SUPABASE_ANON_KEY: token("anon") }

it("requires the same project for the public key, Library endpoint and account settings", () => {
  expect(releaseInputs(env).endpoint).toBe(target + "/functions/v1/library")
  expect(() => releaseInputs({ ...env, VITE_LIBRARY_URL: "https://fixture.test" })).toThrow()
  expect(() => releaseInputs({ ...env, VITE_SUPABASE_ANON_KEY: token("service_role") })).toThrow()
  expect(() => releaseInputs({ ...env, VITE_SUPABASE_URL: target.replace(ref, "b".repeat(20)) })).toThrow()
  expect(() => releaseInputs({})).toThrow()
})

it("checks the release ZIP byte for byte and refuses stray files, changed code or test settings", async () => {
  const root = await mkdtemp(join(tmpdir(), "library-release-"))
  const build = join(root, "build")
  const inputs = releaseInputs(env)
  const bundle = join(build, "assets/popup.js")
  const contents = inputs.endpoint + "\n" + inputs.key
  const archive = (name, extra = []) => {
    const path = join(root, name + ".zip")
    execFileSync("zip", ["-q", path, "manifest.json", "assets/popup.js", ...extra], { cwd: build })
    return path
  }
  try {
    await mkdir(join(build, "assets"), { recursive: true })
    await mkdir(join(build, ".vite"))
    await writeFile(join(build, ".vite/manifest.json"), "{}")
    await writeFile(join(build, "manifest.json"), "{}")
    await writeFile(bundle, contents)
    const good = archive("accepted")
    expect(await verifyPackage(good, build, inputs)).toMatchObject({ entries: 2, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) })
    await expect(verifyPackage(archive("extra", [".vite/manifest.json"]), build, inputs)).rejects.toThrow(/files differ/)
    await writeFile(bundle, contents + "\nhttps://fixture.test")
    await expect(verifyPackage(good, build, inputs)).rejects.toThrow(/bytes differ/)
    await expect(verifyPackage(archive("test"), build, inputs)).rejects.toThrow(/endpoints/)
    await writeFile(bundle, contents + "\n" + token("service_role"))
    await expect(verifyPackage(archive("foreign"), build, inputs)).rejects.toThrow(/Unexpected token/)
  } finally {
    await rm(root, { recursive: true })
  }
})
