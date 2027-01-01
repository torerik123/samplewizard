import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { gzipSync, gunzipSync } from "node:zlib"
import { keyFor, run } from "../../../supabase/functions/library/actions.mjs"

export const sha = (data) => createHash("sha256").update(data).digest("hex")

// A self-contained synthetic backup, separate from both running services.
// Hold it in RAM so a test never leaves credentials or a database dump in the repo.
export async function backup(lab, entries, read) {
  const database = lab.dump()
  const audio = []
  for (const entry of entries) {
    const bytes = await read(entry)
    assert.equal(bytes.length, Number(entry.bytes))
    audio.push({ ...entry, hash: sha(bytes), data: bytes.toString("base64") })
  }
  const archive = gzipSync(JSON.stringify({ database: database.toString("base64"), audio }))
  return { archive, checksum: sha(archive) }
}

export async function restore(lab, snapshot, target) {
  assert.equal(sha(snapshot.archive), snapshot.checksum, "Backup checksum mismatch")
  const { database, audio } = JSON.parse(gunzipSync(snapshot.archive))
  const restored = await lab.restore(Buffer.from(database, "base64"), target)
  const users = await restored`select user_id,user_email,settings from emails order by user_id`
  const expected = await lab.db`select user_id,user_email,settings from emails order by user_id`
  assert.deepEqual([...users], [...expected])
  const ownerIds = new Set(users.map((user) => user.user_id))
  const store = await lab.recoveryStore(target)
  for (const { key, owner, hash, data } of audio) {
    const bytes = Buffer.from(data, "base64")
    assert.equal(sha(bytes), hash)
    if (owner) assert.ok(ownerIds.has(owner))
    const put = await store.request(key, {
      method: "PUT",
      headers: { "If-None-Match": "*" },
      body: bytes,
    })
    assert.ok(put.ok)
    const result = await store.request(key, { method: "GET" })
    assert.ok(result.ok)
    assert.equal(sha(Buffer.from(await result.arrayBuffer())), hash)
  }
  return { restored, store, audio }
}

export async function verifyRecovery(lab, context, accounts) {
  const rows = await lab.db`select uploaded_by as owner,file_url,filename,r2_bytes as bytes
      from files where r2_state='ready' order by file_id`
  const entries = rows.map((row) => ({ ...row, key: keyFor(row.file_url, lab.bucket, row.owner) }))
  const snapshot = await backup(lab, entries, async (row) => {
    const result = await lab.storage.request(row.key, { method: "GET" })
    assert.ok(result.ok)
    return Buffer.from(await result.arrayBuffer())
  })
  const { restored, store, audio } = await restore(lab, snapshot, "restoredestination")
  const state = (
    sql,
  ) => sql`select file_id::text, uploaded_by, filename, file_url, r2_state, r2_source, r2_digest,
          r2_bytes, r2_format, created_at from files order by file_id`
  assert.deepEqual([...(await state(restored))], [...(await state(lab.db))])
  const ctx = { ...context, query: (q, args = []) => restored.unsafe(q, args), storage: store }
  for (const owner of accounts) {
    const visible = []
    let cursor
    do {
      const page = await run(ctx, owner, { action: "list", cursor })
      visible.push(...page.items)
      cursor = page.cursor
    } while (cursor)
    const expected = audio.filter((item) => item.owner === owner)
    assert.equal(visible.length, expected.length)
    for (const item of visible) {
      const { url } = await run(ctx, owner, { action: "read", id: item.id })
      const res = await fetch(url)
      assert.ok(res.ok)
      const original = expected.find((entry) => entry.filename === item.name)
      assert.equal(sha(Buffer.from(await res.arrayBuffer())), original.hash)
    }
  }
  return audio.length
}
