// @vitest-environment node
import { readFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { it, expect } from "vitest"
import { fixture } from "./db.mjs"
import { access } from "../../supabase/functions/library/session.mjs"
import { run } from "../../supabase/functions/library/actions.mjs"

it("isolates the backend, preserves legacy visibility and supports the full recording lifecycle", async () => {
  const ctx = await fixture()
  const { db, query, owners: [owner] } = ctx
  try {
    await db.exec(`
      alter table public.emails enable row level security;
      grant select, insert, update, delete on public.files to anon, authenticated;
      create policy legacy on public.files to public using(true) with check(true);
      insert into public.files(filename,file_url) values ('old.wav','legacy');
    `)
    await db.exec(await readFile("tools/library/policies/backend.sql", "utf8"))
    const [imported] = await query(
      `insert into public.files(uploaded_by,filename,file_url,r2_state,r2_bytes,r2_format,r2_source)
       values ($1,'import.wav',$2,'ready',100,'wav','source') returning file_id`,
      [owner, "r2://" + ctx.bucket + "/" + owner + "/import/abc"],
    )
    for (const role of ["anon", "authenticated"]) {
      await db.exec("set role " + role)
      expect(await query("select has_table_privilege('public.files','TRUNCATE') as allowed"))
        .toEqual([{ allowed: false }])
      expect(await query("select filename from public.files")).toEqual([{ filename: "old.wav" }])
      expect(await query("delete from public.files where r2_state='ready' returning file_id")).toEqual([])
      await expect(query("update public.files set r2_state='ready',r2_bytes=44,r2_format='wav',file_url='r2://other'"))
        .rejects.toMatchObject({ code: "42501" })
      await db.exec("reset role")
    }
    await db.exec("set role library_backend")
    expect(await access(query, "one@example.test", 3)).toBe(owner)
    expect(await access(query, "one@example.test", 3)).toBe(owner)
    expect(await query("select filename from public.files")).toEqual([{ filename: "import.wav" }])
    for (const statement of [
      "select settings from public.emails",
      "update public.files set file_url='r2://other'",
      "delete from public.files",
      "update public.emails set user_email='change@example.test'",
      "insert into public.files(filename,file_url,r2_state,r2_bytes,r2_format) values ('bad.wav','r2://other','ready',44,'wav')",
    ]) await expect(query(statement)).rejects.toMatchObject({ code: "42501" })
    const read = await run(ctx, owner, { action: "read", id: String(imported.file_id) })
    expect(read.url).toContain(owner + "/import/abc")
    const { id } = await run(ctx, owner, {
      action: "reserve", name: "new", requestId: randomUUID(), format: "wav", bytes: 44,
    })
    await run(ctx, owner, { action: "finish", id })
    expect((await run(ctx, owner, { action: "list" })).items).toHaveLength(2)
    await run(ctx, owner, { action: "delete", id })
    expect((await run(ctx, owner, { action: "list" })).items).toHaveLength(1)
  } finally {
    await db.close()
  }
}, 30000)
