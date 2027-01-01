// @vitest-environment node
import { it, expect } from "vitest"
import { hostedTarget } from "./hosted.mjs"
import { hostedPopup } from "./rehearsal/hosted-popup.mjs"

const project = { name: "samplewizard-library-test", ref: "a".repeat(20) }
const key = (data) =>
  "fixture." + Buffer.from(JSON.stringify(data)).toString("base64url") + ".fixture"
const session = (email, ref = project.ref) => ({
  email,
  token: key({ iss: "https://" + ref + ".supabase.co/auth/v1", email, role: "authenticated" }),
})
const target = {
  project,
  anon: key({ ref: project.ref, role: "anon" }),
  bucket: "samplewizard-test-audio",
  sessions: [session("one@example.test"), session("two@example.test")],
}
it("refuses mismatched project, storage target, privileged keys or non-fixture users before a build", () => {
  expect(hostedTarget(target).endpoint).toBe(
    "https://" + project.ref + ".supabase.co/functions/v1/library",
  )
  for (const fields of [
    { project: { ...project, name: "production" } },
    { bucket: "samplewizard-audio" },
    { anon: key({ ref: project.ref, role: "service_role" }) },
    { anon: key({ ref: "b".repeat(20), role: "anon" }) },
    { sessions: [target.sessions[0], target.sessions[0]] },
    { sessions: [target.sessions[0], session("other@example.com")] },
    { sessions: [target.sessions[0], session("other@example.test", "b".repeat(20))] },
  ])
    expect(() => hostedTarget({ ...target, ...fields })).toThrow()
})
it("refuses hosted saves outside the R2 stage without starting a browser", async () => {
  for (const mode of ["legacy", "frozen"])
    await expect(
      hostedPopup(target, {
        mode,
        user: 0,
        files: [],
        name: "drill-123456789abc",
        webm: Buffer.from("1a45dfa3", "hex"),
        save: true,
      }),
    ).rejects.toThrow()
})

it("allows the exact rehearsal bucket with matching test settings and still rejects lookalikes", async () => {
  const { spawnSync } = await import("node:child_process")
  const validate = (name, expected = name) =>
    spawnSync(
      process.execPath,
      ["tools/library/migrate.mjs", "fixture.private.json", "copy", "test", expected],
      { env: { LIBRARY_ENV: "test", R2_BUCKET: name }, encoding: "utf8" },
    ).stderr
  for (const name of ["samplewizard-test", "samplewizard-test-fixture"])
    expect(validate(name)).toContain("Set LIBRARY_DATABASE_URL")
  for (const name of [
    "samplewizard",
    "samplewizard-testing",
    "my-samplewizard-test",
    "samplewizard-test-",
  ])
    expect(validate(name)).toContain("Check target environment and bucket")
  expect(validate("samplewizard-test", "samplewizard-test-fixture")).toContain(
    "Check target environment and bucket",
  )
})
