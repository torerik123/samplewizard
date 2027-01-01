import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { mime } from "../../supabase/functions/library/r2.mjs"

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex")
const version = (row) => [row.id, row.name, row.updated_at, row.created_at, row.bytes].join("|")
const signature = (source) => digest(JSON.stringify(source.items.map(version)))

export async function copy({
  snapshot,
  transaction,
  storage,
  download,
  bucket,
  final = false,
  verifyOnly = false,
  concurrency = 1,
  expectedManifest,
  log,
}) {
  Object.assign(log, {
    complete: false,
    phase: "inventory",
    verified: [],
    stale: [],
    unresolved: [],
    owners: Object.create(null),
    destinationOwners: Object.create(null),
  })
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 3)
    throw Error("Invalid copy concurrency")
  const before = await snapshot()
  log.retained = before.retained
  log.problems = before.problems
  if (before.problems.length) throw Error("Resolve inventory conflicts before copying")
  for (const row of before.items) {
    const owner = (log.owners[row.owner] ??= { count: 0, bytes: 0 })
    owner.count++
    owner.bytes += row.bytes
    log.unresolved.push(digest(version(row)))
  }
  const manifest = log.verified
  log.phase = verifyOnly ? "verify" : "copy"
  const retired = await transaction((q) =>
    q("select r2_source from public.files where r2_source is not null and r2_state <> 'ready'"),
  )
  const blocked = new Set(retired.map((r) => r.r2_source))
  // Never expose a partially verified generation. Retries reuse immutable content keys.
  const identities = [...log.unresolved]
  async function transfer(row, identity) {
    if (blocked.has(identity)) throw Error("Retired recording. Resolve privately before retry.")
    const bytes = await download(row)
    if (bytes.byteLength !== row.bytes) throw Error("Source size changed")
    const checksum = digest(bytes)
    const key = row.owner + "/import/" + identity
    let object = await storage.request(key, { method: "GET" })
    if (object.status === 404 && !verifyOnly) {
      const result = await storage.request(key, {
        method: "PUT",
        headers: { "Content-Type": mime[row.format], "If-None-Match": "*" },
        body: bytes,
      })
      if (!result.ok && result.status !== 412) throw Error("Conditional copy failed")
      object = await storage.request(key, { method: "GET" })
    }
    if (
      !object.ok ||
      digest(new Uint8Array(await object.arrayBuffer())) !== checksum ||
      object.headers.get("content-type") !== mime[row.format]
    )
      throw Error("Destination mismatch for " + identity)
    const item = {
      id: identity,
      owner: row.owner,
      url: "r2://" + bucket + "/" + key,
      checksum,
      filename: row.base + ".wav",
      created: row.created_at,
      format: row.format,
      bytes: row.bytes,
    }
    return item
  }
  // A failed batch must drain before the caller writes the report. Preserve source ordering.
  for (let start = 0; start < before.items.length; start += concurrency) {
    const batch = before.items.slice(start, start + concurrency)
    const results = await Promise.allSettled(
      batch.map((row, i) => transfer(row, identities[start + i])),
    )
    for (const result of results) {
      if (result.status === "fulfilled") {
        manifest.push(result.value)
        log.unresolved.splice(log.unresolved.indexOf(result.value.id), 1)
      }
    }
    const failed = results.find((r) => r.status === "rejected")
    if (failed) throw failed.reason
  }
  log.phase = "recheck source"
  const after = await snapshot()
  if (
    after.problems.length ||
    before.retained?.version !== after.retained?.version ||
    signature(before) !== signature(after)
  )
    throw Error("Source changed during copy. Retry.")
  if (expectedManifest !== undefined && !isDeepStrictEqual(manifest, expectedManifest))
    throw Error("Verified object manifest changed. Review before importing metadata.")
  log.phase = "reconcile metadata"
  const stale = []
  await transaction(async (q) => {
    await q("select pg_advisory_xact_lock(8123341)")
    const previous = await q("select * from public.files where r2_source is not null for update")
    const prior = new Map(previous.map((row) => [row.r2_source, row]))
    const active = new Set(manifest.map((item) => item.id))
    for (const old of previous) {
      if (old.r2_state !== "ready" || active.has(old.r2_source)) continue
      if (!final || verifyOnly) throw Error("Late changes require a frozen final reconciliation")
      await q("update public.files set r2_state='stale' where file_id=$1", [old.file_id])
      stale.push(old.file_id)
    }
    for (const item of manifest) {
      log.currentMapping = item.id
      const old = prior.get(item.id)
      if (old) {
        if (
          old.file_url !== item.url ||
          old.r2_digest !== item.checksum ||
          old.filename !== item.filename ||
          old.uploaded_by !== item.owner ||
          Number(old.r2_bytes) !== item.bytes ||
          old.r2_format !== item.format
        )
          throw Error("Existing mapping differs")
        if (old.r2_state !== "ready")
          throw Error("Retired recording. Resolve privately before retry.")
        continue
      }
      if (verifyOnly) throw Error("Missing mapping")
      await q(
        `insert into public.files(uploaded_by,filename,file_url,created_at,r2_format,r2_bytes,r2_source,r2_digest,r2_state)
         values($1,$2,$3,$4::text::timestamptz,$5,$6,$7,$8,'ready')`,
        [
          item.owner,
          item.filename,
          item.url,
          item.created,
          item.format,
          item.bytes,
          item.id,
          item.checksum,
        ],
      )
    }
    delete log.currentMapping
    log.phase = "compare owners"
    const totals = await q(
      `select uploaded_by::text as owner, count(*)::int as count, sum(r2_bytes)::text as bytes
       from public.files where r2_source is not null and r2_state='ready' group by uploaded_by`,
    )
    for (const row of totals) {
      log.destinationOwners[row.owner] = { count: Number(row.count), bytes: Number(row.bytes) }
    }
    if (!isDeepStrictEqual(log.owners, log.destinationOwners))
      throw Error("Imported owner counts or bytes differ")
    // Keep timestamps as text across the JS driver. Compare inside PostgreSQL so
    // a loss of microseconds, including a trigger changing a new row, rolls back.
    log.phase = "compare metadata"
    const [result] = await q(
      `select count(*)::int as matched
       from jsonb_to_recordset($1::text::jsonb) as m(
         id text, owner uuid, url text, checksum text, filename text,
         created timestamptz, format text, bytes bigint
       ) join public.files f on f.r2_source=m.id
       where f.r2_state='ready' and f.uploaded_by=m.owner and f.file_url=m.url
         and f.r2_digest=m.checksum and f.filename=m.filename and f.created_at=m.created
         and f.r2_format=m.format and f.r2_bytes=m.bytes`,
      [JSON.stringify(manifest)],
    )
    if (result.matched !== manifest.length) throw Error("Imported metadata differs")
  })
  log.stale = stale
  log.phase = "complete"
  log.complete = true
}
