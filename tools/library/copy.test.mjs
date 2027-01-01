// @vitest-environment node
import { it, expect } from "vitest"
import { copy } from "./copy.mjs"
import { downloadSource } from "./source.mjs"
import { fixture } from "./db.mjs"
import { run } from "../../supabase/functions/library/actions.mjs"

it("retries interrupted source reads and throttling without following redirects", async () => {
  const row = { name: "owner/Old take (1).wav" }
  const env = { SUPABASE_URL: "https://fixture.test", SUPABASE_SERVICE_ROLE_KEY: "test" }
  let requests = 0
  const nonces = new Set()
  const bytes = await downloadSource(row, env, async (url, init) => {
    const nonce = url.searchParams.get("cacheNonce")
    expect(nonce).toBeTruthy()
    expect(url.searchParams.get("download")).toBe(nonce)
    expect(nonces.has(nonce)).toBe(false)
    nonces.add(nonce)
    expect(url.pathname).toBe(
      "/storage/v1/object/authenticated/uploaded_files/owner/Old%20take%20(1).wav",
    )
    expect(init.redirect).toBe("error")
    expect(init.headers.Authorization).toBe("Bearer test")
    if (++requests === 1) throw new TypeError("Connection reset")
    if (requests === 2) return new Response(null, { status: 429 })
    return new Response(new Uint8Array([1, 2]))
  })
  expect(bytes).toEqual(new Uint8Array([1, 2]))
  await expect(
    downloadSource(row, env, async () => {
      requests++
      return new Response(null, { status: 403 })
    }),
  ).rejects.toThrow("Source download failed")
  expect(requests).toBe(4)
  await expect(
    downloadSource(row, { ...env, SUPABASE_URL: "http://fixture.test" }),
  ).rejects.toThrow("HTTPS")
})

it("gets fresh source bytes for a same-size replacement at the same path", async () => {
  const row = { name: "owner/take.wav" }
  const env = { SUPABASE_URL: "https://fixture.test", SUPABASE_SERVICE_ROLE_KEY: "test" }
  const cached = new Map()
  let current = 1
  const request = async (url) => {
    // The hosted authenticated endpoint ignored other query parameters on a cached path.
    const key = url.pathname + url.searchParams.get("download")
    if (!cached.has(key)) cached.set(key, current)
    return new Response(new Uint8Array([cached.get(key)]))
  }
  expect(await downloadSource(row, env, request)).toEqual(new Uint8Array([1]))
  current = 2
  expect(await downloadSource(row, env, request)).toEqual(new Uint8Array([2]))
})

it("discards a cached download and retries with a fresh URL", async () => {
  const row = { name: "owner/take.wav" }
  const env = { SUPABASE_URL: "https://fixture.test", SUPABASE_SERVICE_ROLE_KEY: "test" }
  let attempts = 0
  const result = await downloadSource(row, env, async () => {
    attempts++
    return new Response(new Uint8Array([attempts]), {
      headers: { "cf-cache-status": attempts === 1 ? "HIT" : "MISS" },
    })
  })
  expect(result).toEqual(new Uint8Array([2]))
})

it("resumes, verifies, reconciles late changes, and refuses to restore a deleted file", async () => {
  const ctx = await fixture()
  try {
    const [a, b] = ctx.owners
    const row = (owner, id, base = "same") => ({
      owner,
      id,
      base,
      name: owner + "/" + base + ".wav",
      bytes: 200,
      format: "wav",
      created_at: "2026-01-01 00:00:00.123456+00",
      updated_at: 1,
    })
    const legacyName = "Old sample (take 2, raw)"
    let items = [row(a, 1, legacyName), row(b, 2, legacyName)]
    const objects = new Map()
    let interrupted = true
    const options = {
      ...ctx,
      snapshot: async () => ({ items: structuredClone(items), problems: [] }),
      download: async (r) => new Uint8Array(r.bytes).fill(r.id),
      storage: {
        ...ctx.storage,
        request: async (key, init) => {
          if (init.method === "DELETE") {
            objects.delete(key)
            return new Response()
          }
          if (init.method === "PUT") {
            if (objects.has(key)) throw Error("overwrite")
            if (interrupted && objects.size === 1) throw Error("interrupted")
            objects.set(key, init.body)
            return new Response()
          }
          return objects.has(key)
            ? new Response(objects.get(key), { headers: { "Content-Type": "audio/wav" } })
            : new Response("", { status: 404 })
        },
      },
      log: { verified: [], stale: [] },
    }
    const list = async (owner) => (await run(ctx, owner, { action: "list" })).items
    await expect(copy(options)).rejects.toThrow("interrupted")
    expect(options.log).toMatchObject({ complete: false, phase: "copy" })
    expect(options.log.unresolved).toHaveLength(1)
    expect(options.log.verified).toHaveLength(1)
    expect(await list(a)).toEqual([])
    interrupted = false
    // A database trigger changing a row must fail reconciliation before publication.
    await ctx.db.exec(`
      create function alter_test_size() returns trigger language plpgsql as $$
      begin new.r2_bytes := new.r2_bytes + 1; return new; end $$;
      create trigger change_test_size before insert on public.files
        for each row execute function alter_test_size();
    `)
    await expect(copy(options)).rejects.toThrow("owner counts or bytes differ")
    expect(options.log).toMatchObject({ phase: "compare owners", complete: false })
    expect(options.log.destinationOwners[a].bytes).toBe(201)
    expect(await list(a)).toEqual([])
    expect(await list(b)).toEqual([])
    await ctx.db.exec("drop trigger change_test_size on public.files")
    await ctx.db.exec(`
      create function truncate_test_date() returns trigger language plpgsql as $$
      begin new.created_at := date_trunc('milliseconds',new.created_at); return new; end $$;
      create trigger change_test_date before insert on public.files
        for each row execute function truncate_test_date();
    `)
    await expect(copy(options)).rejects.toThrow("Imported metadata differs")
    expect(await list(a)).toEqual([])
    await ctx.db.exec("drop trigger change_test_date on public.files")
    await copy(options)
    const [stored] = await ctx.query("select created_at::text as created from public.files limit 1")
    expect(stored.created).toBe(items[0].created_at)
    await copy(options)
    await copy({ ...options, verifyOnly: true })
    expect(options.log).toMatchObject({
      complete: true,
      unresolved: [],
      owners: { [a]: { count: 1, bytes: 200 }, [b]: { count: 1, bytes: 200 } },
    })
    expect(options.log.destinationOwners).toEqual(options.log.owners)
    expect(options.log.verified).toHaveLength(2)
    expect(objects.size).toBe(2)
    const original = (await list(a))[0]
    expect(original.name).toBe(legacyName + ".wav")
    expect((await list(b))[0].id).not.toBe(original.id)
    const key = objects.keys().next().value
    objects.get(key)[0] = 8
    await expect(copy(options)).rejects.toThrow("mismatch")
    expect(options.log.complete).toBe(false)
    expect(options.log.unresolved).toHaveLength(2)
    expect(options.log.unresolved[0]).toBe(key.split("/").at(-1))
    objects.get(key)[0] = 1
    await expect(
      copy({
        ...options,
        download: async (r) => {
          items[0].updated_at++
          return options.download(r)
        },
      }),
    ).rejects.toThrow("Source changed")
    items = [row(a, 3, legacyName), row(a, 4, "late")]
    await expect(copy(options)).rejects.toThrow("frozen")
    await copy({ ...options, final: true })
    expect(options.log.destinationOwners).toEqual({ [a]: { count: 2, bytes: 400 } })
    expect(options.log.stale).toHaveLength(2)
    expect(await list(b)).toEqual([])
    expect(await list(a)).toHaveLength(2)
    expect((await list(a)).map((r) => r.id)).not.toContain(original.id)
    await run(options, a, { action: "delete", id: (await list(a))[0].id })
    const size = objects.size
    await expect(copy({ ...options, final: true })).rejects.toThrow("Retired")
    expect(objects.size).toBe(size)
    expect(await list(a)).toHaveLength(1)
  } finally {
    await ctx.db.close()
  }
}, 30000)
