// @vitest-environment node
import { beforeEach, beforeAll, afterAll, it, expect, vi } from "vitest"
import { inventory } from "./inventory.mjs"
import { fixture } from "./db.mjs"
import { subject, access } from "../../supabase/functions/library/session.mjs"
import { run } from "../../supabase/functions/library/actions.mjs"
import { cleanup } from "./cleanup.mjs"
let ctx, a, b
beforeAll(async () => {
  ctx = await fixture()
  ;[a, b] = ctx.owners
}, 30000)
beforeEach(async () => {
  await ctx.db.exec("truncate public.files, library_private.request_windows")
})
afterAll(() => ctx.db.close())
const save = (name = "test") => ({
  action: "reserve",
  name,
  requestId: crypto.randomUUID(),
  bytes: 200,
  format: "webm",
})
it("rejects invalid tokens and missing or ambiguous account mappings", async () => {
  const token = "Bearer test"
  const env = { SUPABASE_URL: "https://example.test" }
  const fake = (data) => async () => Response.json(data)
  await expect(
    subject(token, env, fake({ email: "one@example.test", id: a })),
  ).rejects.toMatchObject({ status: 401 })
  await expect(
    subject(token, env, async () => new Response("", { status: 401 })),
  ).rejects.toMatchObject({ status: 401 })
  await ctx.query("select set_config('request.jwt.claims',$1,false)", [
    JSON.stringify({ email: "one@example.test" }),
  ])
  const [identity] = await ctx.query("select public.library_identity() as email")
  const email = await subject(token, env, fake(identity.email))
  await expect(access(ctx.query, "missing@example.test", 1)).rejects.toMatchObject({ status: 403 })
  expect(await access(ctx.query, email, 1)).toBe(a)
  await expect(access(ctx.query, email, 1)).rejects.toMatchObject({ status: 429 })
})
it("warns only at storage threshold crossings without logging user data", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  try {
    const server = { ...ctx, limits: { ...ctx.limits, total: 1000 } }
    await run(server, a, { ...save("start"), bytes: 600 })
    const boundary = { ...save("boundary"), bytes: 100 }
    await run(server, a, boundary)
    await run(server, a, boundary)
    await run(server, b, { ...save("second"), bytes: 100 })
    await run(server, b, { ...save("third"), bytes: 90 })
    expect(warn.mock.calls).toEqual([
      ["Library storage threshold", "warning"],
      ["Library storage threshold", "action"],
    ])
  } finally {
    warn.mockRestore()
  }
})
it("serializes reservations and excludes pending entries until verified", async () => {
  const input = save()
  const [first, second] = await Promise.all([run(ctx, a, input), run(ctx, a, input)])
  expect(second.id).toBe(first.id)
  expect((await run(ctx, a, { action: "list" })).items).toHaveLength(0)
  await expect(run(ctx, a, { ...save(), format: "wav" })).rejects.toMatchObject({ status: 409 })
  const finish = { action: "finish", id: first.id }
  await expect(
    run({ ...ctx, storage: { verify: async () => false } }, a, finish),
  ).rejects.toMatchObject({ status: 422 })
  const result = await run(ctx, a, finish)
  expect(await run(ctx, a, input)).toEqual(result)
  for (const action of ["finish", "read", "delete"])
    await expect(run(ctx, b, { action, id: first.id })).rejects.toMatchObject({ status: 404 })
  expect((await run(ctx, b, { action: "list" })).items).toHaveLength(0)
  const other = await run(ctx, b, save())
  expect(other.url).not.toBe(first.url)
  expect((await run(ctx, a, { action: "read", id: first.id })).url).toContain(a)
})
it("prevents oversubscription and still permits reads with saves paused", async () => {
  const {id} = await run(ctx, a, save())
  await run(ctx, a, {action:"finish", id})
  const limited = { ...ctx, limits: { ...ctx.limits, total: 400 } }
  const results = await Promise.allSettled([
    run(limited, a, save("last")),
    run(limited, b, save("last")),
  ])
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
  for (const limit of [{ file: 199 }, { owner: 199 }, { total: 300 }, { save: false }]) {
    const c = { ...ctx, limits: { ...ctx.limits, ...limit } }
    await expect(run(c, b, save("blocked"))).rejects.toMatchObject({
      status: limit.save === false ? 503 : 413,
    })
    expect((await run(c, a, { action: "list" })).items.length).toBe(1)
  }
})
it("retries a failed delete by ID and protects a replacement", async () => {
  const {id} = await run(ctx, a, save())
  await run(ctx, a, {action:"finish",id})
  const del = { action: "delete", id }
  await ctx.query("update files set r2_expires=now() where file_id=$1", [id])
  const request = vi
    .fn()
    .mockResolvedValueOnce(new Response("", { status: 500 }))
    .mockResolvedValue(new Response())
  const c = { ...ctx, storage: { ...ctx.storage, request } }
  await expect(run(c, a, del)).rejects.toMatchObject({ status: 503 })
  await expect(run(c, a, { action: "read", id })).rejects.toMatchObject({ status: 404 })
  await run(c, a, del)
  const replacement = await run(c, a, save())
  await run(c, a, del)
  expect(request).toHaveBeenCalledTimes(2)
  expect(replacement.id).not.toBe(id)
})
it("hides a newly deleted recording until only its own upload window has closed", async () => {
  const request = vi.fn(async () => new Response(null, { status: 204 }))
  const server = { ...ctx, storage: { ...ctx.storage, request } }
  const first = await run(server, a, save("same"))
  const second = await run(server, b, save("same"))
  for (const [user, item] of [[a, first], [b, second]])
    await run(server, user, { action: "finish", id: item.id })
  const del = { action: "delete", id: first.id }
  await expect(run(server, b, del)).rejects.toMatchObject({ status: 404 })
  await run(server, a, del)
  await run(server, a, del)
  expect(request).not.toHaveBeenCalled()
  expect((await run(server, a, { action: "list" })).items).toEqual([])
  await expect(run(server, a, { action: "read", id: first.id })).rejects.toMatchObject({ status: 404 })
  await expect(run(server, a, { action: "finish", id: first.id })).rejects.toMatchObject({ status: 422 })
  const limited = { ...server, limits: { ...server.limits, owner: 200 } }
  await expect(run(limited, a, save("new"))).rejects.toMatchObject({ status: 413 })
  await ctx.query("update files set r2_expires=now() where file_id=$1", [first.id])
  await run(server, a, del)
  const replacement = await run(limited, a, save("same"))
  await run(server, a, del)
  expect(request).toHaveBeenCalledTimes(1)
  expect(request).toHaveBeenCalledWith(new URL(first.url).pathname.slice(1), { method: "DELETE" })
  expect(replacement.url).not.toBe(first.url)
  expect((await run(server, b, { action: "read", id: second.id })).url).toBe(second.url)
})
it("charges imported and abandoned bytes at the exact owner, file and total limits", async () => {
  await ctx.query(
    `insert into files(uploaded_by,filename,file_url,r2_bytes,r2_format,r2_state,r2_source)
     values ($1,'import.wav','r2://bucket/import',100,'wav','ready','import')`, [a],
  )
  const server = { ...ctx, limits: { owner: 300, total: 500, file: 200, save: true } }
  await expect(run(server, a, { ...save(), bytes: 201 })).rejects.toMatchObject({ status: 413 })
  const saved = await run(server, a, save("exact"))
  await run(server, a, { action: "finish", id: saved.id })
  await expect(run(server, a, save("over"))).rejects.toMatchObject({ status: 413 })
  const pending = await run(server, b, save("pending"))
  await ctx.query("update files set r2_expires=now()-interval '2 hours' where file_id=$1", [pending.id])
  await expect(run(server, b, { action: "finish", id: pending.id })).rejects.toMatchObject({ status: 409 })
  expect((await run(server, b, { action: "list" })).items).toEqual([])
  await expect(run(server, b, { ...save("over"), bytes: 44 })).rejects.toMatchObject({ status: 413 })
  await expect(run(server, b, { action: "delete", id: pending.id })).rejects.toMatchObject({ status: 409 })
  const target = { environment: "test", expectedBucket: ctx.bucket }
  const preview = await cleanup(server, target)
  expect(preview.candidates.map(row => row.id)).toEqual([pending.id])
  await cleanup(server, target, preview)
  expect((await run(server, b, save("retry"))).id).not.toBe(pending.id)
})
it("cleanup only touches reviewed keys and rechecks eligibility at execution", async () => {
  const target = { environment: "test", expectedBucket: ctx.bucket }
  const request = vi.fn(async () => new Response(null, { status: 204 }))
  const server = { ...ctx, storage: { ...ctx.storage, request } }
  const first = await run(server, a, save("first"))
  const changed = await run(server, a, save("changed"))
  await ctx.query("update files set r2_expires=now()-interval '2 hours'")
  const preview = await cleanup(server, target)
  expect(preview.candidates).toHaveLength(2)
  expect(request).not.toHaveBeenCalled()
  const later = await run(server, a, save("later"))
  await ctx.query("update files set r2_expires=now()-interval '2 hours' where file_id=$1", [later.id])
  await ctx.query("update files set r2_expires=now()+interval '10 minutes' where file_id=$1", [changed.id])
  await expect(cleanup(server, target, { ...preview, expectedBucket: "another" })).rejects.toThrow()
  await expect(cleanup(server, target, { ...preview, complete: false })).rejects.toThrow()
  expect(request).not.toHaveBeenCalled()
  const result = await cleanup(server, target, preview)
  expect(result.removed).toEqual([first.id])
  expect(result.skipped).toEqual([changed.id])
  await cleanup(server, target, preview)
  expect(request).toHaveBeenCalledTimes(1)
  expect(request).toHaveBeenCalledWith(new URL(first.url).pathname.slice(1), { method: "DELETE" })
  expect((await cleanup(server, target)).candidates.map(row => row.id)).toEqual([later.id])
})
it("pages 51 rows with identical timestamps exactly once without leaking keys", async () => {
  await ctx.query(
    `insert into files(uploaded_by,filename,file_url,r2_bytes,r2_format,r2_state)
 select $1,i::text,'r2://bucket/'||i,44,'wav','ready' from generate_series(1,51) i`,
    [a],
  )
  const page = await run(ctx, a, { action: "list" })
  const end = await run(ctx, a, { action: "list", cursor: page.cursor })
  expect(end.cursor).toBeNull()
  expect(page.items).toHaveLength(50)
  expect(new Set([...page.items, ...end.items].map((f) => f.id)).size).toBe(51)
  expect(page.items[0]).not.toHaveProperty("file_url")
})
it("reads the storage catalog in a consistent paged snapshot", async () => {
  await ctx.db.exec(`create schema storage;
    create table storage.objects(id uuid default gen_random_uuid(), bucket_id text, name text,
    created_at timestamptz default now(), updated_at timestamptz default now(), metadata jsonb);
    insert into storage.objects(bucket_id,name,metadata)
      select 'uploaded_files',user_id::text || '/same.wav','{"size":844,"mimetype":"audio/wav"}' from emails;`)
  const result = await ctx.transaction(q=>inventory(q,1))
  expect(result).toMatchObject({count:2,bytes:1688,problems:[]})
  expect(result.owners[a].bytes).toBe(844)
  expect(result.owners[b].bytes).toBe(844)
})
