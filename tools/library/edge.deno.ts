import { bucket, libraryBucket } from "../../supabase/functions/library/r2.mjs"
import { subject } from "../../supabase/functions/library/session.mjs"
import { databaseSsl } from "../../supabase/functions/library/ssl.mjs"
import { run } from "../../supabase/functions/library/actions.mjs"

function check(ok: boolean) {
  if (!ok) throw new Error("Edge assertion failed")
}
Deno.test("the Edge Function requires its own complete set of R2 credentials", async () => {
  const legacy = {
    R2_ACCOUNT_ID: "f".repeat(32),
    R2_BUCKET: "unrelated",
    R2_ACCESS_KEY_ID: "unrelated",
    R2_SECRET_ACCESS_KEY: "unrelated",
  }
  const keys = {
    LIBRARY_R2_ACCOUNT_ID: "a".repeat(32),
    LIBRARY_R2_BUCKET: "test-bucket",
    LIBRARY_R2_ACCESS_KEY_ID: "library",
    LIBRARY_R2_SECRET_ACCESS_KEY: "test",
  }
  for (const name of Object.keys(keys)) {
    let rejected = false
    try {
      libraryBucket({ ...legacy, ...keys, [name]: undefined })
    } catch {
      rejected = true
    }
    check(rejected)
  }
  const storage = libraryBucket({ ...legacy, ...keys })
  const context = {
    storage, bucket: storage.name,
    query: () => Promise.resolve([{ file_url: "r2://test-bucket/owner/test", r2_state: "ready" }]),
  }
  const result = await run(context, "owner", { action: "read", id: "123" })
  if (!("url" in result)) throw Error("Read should sign the configured bucket")
  const url = new URL(result.url)
  check(url.hostname === keys.LIBRARY_R2_ACCOUNT_ID + ".r2.cloudflarestorage.com")
  check(url.pathname === "/test-bucket/owner/test")
  check(url.searchParams.get("X-Amz-Credential")?.startsWith("library/") === true)
})
Deno.test("database connections verify the server with system and custom CAs", () => {
  check(databaseSsl(undefined) === "verify-full")
  const ssl = databaseSsl("first\\nsecond")
  check(typeof ssl === "object" && ssl.rejectUnauthorized === true && ssl.ca === "first\nsecond")
})
Deno.test("PostgREST receives the original bearer and returns the signed email claim", async () => {
  const env = { SUPABASE_URL: "https://fixture.test", SUPABASE_ANON_KEY: "fixture" }
  const value = await subject(
    "Bearer session",
    env,
    (url: RequestInfo | URL, init?: RequestInit) => {
      check(url === "https://fixture.test/rest/v1/rpc/library_identity")
      check(new Headers(init?.headers).get("authorization") === "Bearer session")
      return Promise.resolve(Response.json("test@example.test"))
    },
  )
  check(value === "test@example.test")
})
Deno.test(
  "R2 signs PUT constraints and checks range, size, MIME type and magic bytes",
  async () => {
    const storage = bucket({
      R2_ACCOUNT_ID: "f".repeat(32),
      R2_BUCKET: "test-bucket",
      R2_ACCESS_KEY_ID: "test",
      R2_SECRET_ACCESS_KEY: "test",
    })
    const row = { object_key: "owner/test", format: "wav", bytes: 844 }
    const upload = new URL(await storage.sign(row.object_key, row, undefined))
    check(
      upload.searchParams.get("X-Amz-SignedHeaders") ===
        "content-length;content-type;host;if-none-match",
    )
    const original = globalThis.fetch
    const data = new Uint8Array(44)
    data.set(new TextEncoder().encode("RIFF1234WAVE"))
    try {
      globalThis.fetch = (input: RequestInfo | URL) => {
        check(input instanceof Request && input.headers.get("range") === "bytes=0-43")
        return Promise.resolve(
          new Response(data.slice(), {
            status: 206,
            headers: { "Content-Range": "bytes 0-43/844", "Content-Type": "audio/wav" },
          }),
        )
      }
      check(await storage.verify(row))
      check(!(await storage.verify({ ...row, bytes: 843 })))
      data[0] = 0
      check(!(await storage.verify(row)))
    } finally {
      globalThis.fetch = original
    }
  },
)
