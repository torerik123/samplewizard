import { LibraryError as Failure } from "./session.mjs"

export function level(used, limit) {
  if (!Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(limit) || limit < 1)
    throw Error("Invalid usage sample")
  return used >= limit * 0.8 ? "action" : used >= limit * 0.7 ? "warning" : "ok"
}

const visible = (row) => ({
  id: String(row.file_id),
  name: row.filename,
  created_at: row.created_at,
  format: row.r2_format,
  bytes: Number(row.r2_bytes),
})

export function keyFor(uri, bucket, owner) {
  const prefix = "r2://" + bucket + "/"
  const key = uri.slice(prefix.length)
  if (!uri.startsWith(prefix) || !key.startsWith(owner + "/") || !/^[a-z0-9/-]+$/i.test(key))
    throw new Failure(409, "Invalid location")
  return key
}

async function reserve({ transaction, limits, bucket }, owner, input) {
  const { name, format, bytes, requestId } = input
  if (!limits.save || !limits.total || !limits.owner || !limits.file)
    throw new Failure(503, "Cloud saves are paused. Download locally.")
  if (
    typeof name !== "string" ||
    !/^[a-zA-Z0-9_.-]{1,200}$/.test(name) ||
    !["webm", "wav"].includes(format) ||
    !Number.isSafeInteger(bytes) ||
    bytes < 44 ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(requestId)
  )
    throw new Failure(400, "Invalid recording")
  if (bytes > limits.file) throw new Failure(413, "Recording too large. Download locally.")
  const filename = name + ".wav"
  return transaction(async (q) => {
    // All writers reserve against the same budget, including incomplete uploads.
    await q("select pg_advisory_xact_lock(8123341)")
    const [existing] = await q(
      `select *,r2_expires>now()+interval '2 minutes' as renewable
      from public.files where uploaded_by=$1 and r2_request=$2`,
      [owner, requestId],
    )
    if (existing) {
      if (
        existing.filename !== filename ||
        Number(existing.r2_bytes) !== bytes ||
        existing.r2_format !== format ||
        !(existing.r2_state === "ready" || (existing.r2_state === "pending" && existing.renewable))
      )
        throw new Failure(409, "Reservation expired or changed")
      return existing
    }
    const [taken] = await q(
      "select file_id from public.files where uploaded_by=$1 and filename=$2 and r2_state in ('ready','pending','deleting')",
      [owner, filename],
    )
    if (taken) throw new Failure(409, "A file with that name already exists.")
    const [usage] = await q(
      `select coalesce(sum(r2_bytes),0) as total,
      coalesce(sum(r2_bytes) filter(where uploaded_by=$1),0) as personal
      from public.files where r2_state is not null and r2_state<>'deleted'`,
      [owner],
    )
    const before = Number(usage.total)
    if (before + bytes > limits.total || Number(usage.personal) + bytes > limits.owner)
      throw new Failure(413, "Library storage limit reached. Download locally.")
    const url = "r2://" + bucket + "/" + owner + "/" + crypto.randomUUID()
    const [row] = await q(
      `insert into public.files (uploaded_by,filename,file_url,r2_format,r2_bytes,r2_state,r2_request,r2_expires)
      values ($1,$2,$3,$4,$5,'pending',$6,now()+interval '15 minutes') returning *`,
      [owner, filename, url, format, bytes, requestId],
    )
    // Only warn on a threshold crossing. Keep account and recording data out of the logs.
    const status = level(before + bytes, limits.total)
    if (status !== level(before, limits.total)) console.warn("Library storage threshold", status)
    return row
  })
}

export async function run(ctx, owner, input) {
  const { query: q, storage, bucket } = ctx
  const { action, id } = input
  if (action === "list") {
    const cursor = input.cursor
    const args = [owner]
    let condition = ""
    if (cursor) {
      if (!/^\d+$/.test(cursor)) throw new Failure(400, "Invalid cursor")
      condition =
        "and (created_at,file_id)<(select created_at,file_id from public.files where uploaded_by=$1 and file_id=$2)"
      args.push(cursor)
    }
    const rows = await q(
      `select * from public.files where uploaded_by=$1 and r2_state='ready' ${condition}
      order by created_at desc,file_id desc limit 51`,
      args,
    )
    return {
      items: rows.slice(0, 50).map(visible),
      cursor: rows.length > 50 ? String(rows[49].file_id) : null,
    }
  }
  if (action === "reserve") {
    const row = await reserve(ctx, owner, input)
    if (row.r2_state === "ready") return { item: visible(row) }
    return {
      id: String(row.file_id),
      url: await storage.sign(keyFor(row.file_url, bucket, owner), input),
    }
  }
  if (!/^\d+$/.test(id)) throw new Failure(400, "Invalid file")
  const [row] = await q(
    "select * from public.files where uploaded_by=$1 and file_id=$2 and r2_state is not null",
    [owner, id],
  )
  if (!row) throw new Failure(404, "Recording unavailable")
  const key = keyFor(row.file_url, bucket, owner)
  if (action === "read" && row.r2_state === "ready") return { url: await storage.sign(key) }
  if (action === "finish") {
    if (row.r2_state === "ready") return { item: visible(row) }
    if (
      row.r2_state !== "pending" ||
      !(await storage.verify({
        object_key: key,
        bytes: Number(row.r2_bytes),
        format: row.r2_format,
      }))
    )
      throw new Failure(422, "Upload verification failed")
    const [saved] = await q(
      `update public.files set r2_state='ready' where file_id=$1 and uploaded_by=$2
      and r2_state='pending' and r2_expires>now() returning *`,
      [id, owner],
    )
    if (!saved) throw new Failure(409, "Reservation expired. Retry the save.")
    return { item: visible(saved) }
  }
  if (action === "delete") {
    if (row.r2_state === "deleted") return { deleted: true }
    if (!["ready", "deleting"].includes(row.r2_state))
      throw new Failure(409, "Recording unavailable")
    // Keep a tombstone even if R2 times out. Repeated requests target the same key.
    const [intent] = await q(
      `update public.files set r2_state='deleting'
      where file_id=$1 and uploaded_by=$2 and r2_state in ('ready','deleting')
      returning r2_expires is null or r2_expires<=now() as removable`,
      [id, owner],
    )
    if (intent?.removable) await removeObject(q, storage, key, id, owner)
    return { deleted: true }
  }
  throw new Failure(404, "Recording unavailable")
}

// Defer destruction while an outstanding PUT link could re-create the object.
export async function removeObject(q, storage, key, id, owner) {
  const response = await storage.request(key, { method: "DELETE" })
  if (!response.ok && response.status !== 404)
    throw new Failure(503, "Deletion pending. Retry later.")
  await q(
    "update public.files set r2_state='deleted' where uploaded_by=$1 and file_id=$2 and r2_state='deleting'",
    [owner, id],
  )
}
