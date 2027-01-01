import postgres from "postgres"
import { createHash } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { databaseSsl } from "../../supabase/functions/library/ssl.mjs"

// Pin the operator's decision to a single storage object and metadata version.
export function retainedVersion(row) {
  const identity = [row.id, row.name, row.created_at, row.updated_at, Number(row.size)]
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex")
}

export function selectionVersion(items) {
  const versions = items.map(retainedVersion).sort()
  return createHash("sha256").update(versions.join("\n")).digest("hex")
}

export async function reviewedInventory(query, path) {
  if (!path) return inventory(query)
  if (!path.endsWith(".private.json")) throw Error("Expected a private retention record")
  const { version, selection } = JSON.parse(await readFile(path, "utf8"))
  if (!/^[0-9a-f]{64}$/.test(version)) throw Error("Invalid retained version")
  return checkSelection(await inventory(query, 500, version), selection)
}

export function checkSelection(result, selection) {
  if (result.problems.length || selectionVersion(result.items) !== selection)
    throw Error(
      "Source no longer matches the reviewed selection. Review the new inventory before copying.",
    )
  return result
}

export async function inventory(query, limit = 500, keepVersion) {
  let retained
  const items = [],
    problems = [],
    owners = Object.create(null),
    formats = {}
  let cursor = "",
    markers = 0,
    bytes = 0,
    largest = 0
  const names = new Set()
  function count(group, key, size) {
    const entry = (group[key] ??= { count: 0, bytes: 0 })
    entry.count++
    entry.bytes += size
  }
  while (true) {
    const page = await query(
      `select o.id::text, o.name, o.created_at::text as created_at, o.updated_at::text as updated_at,
      o.metadata->>'size' as size, o.metadata->>'mimetype' as mime,
      (select count(*)::int from public.emails where user_id::text=split_part(o.name,'/',1)) as matches
      from storage.objects o where bucket_id='uploaded_files' and o.name collate "C" > $1
      order by o.name collate "C" limit $2`,
      [cursor, limit],
    )
    for (const row of page) {
      cursor = row.name
      const [owner, file, ...extra] = row.name.split("/")
      const size = Number(row.size)
      if (keepVersion && row.matches === 0 && retainedVersion(row) === keepVersion) {
        if (retained) throw Error("Ambiguous retained file")
        retained = { version: keepVersion, bytes: size }
        continue
      }
      if (file === ".emptyFolderPlaceholder" && !extra.length && !size) {
        markers++
        continue
      }
      const format = file?.split(".").pop()?.toLowerCase()
      const base = file?.slice(0, -(format?.length + 1))
      const logical = owner + "/" + base
      if (
        row.matches !== 1 ||
        !file?.includes(".") ||
        extra.length ||
        // Imported names can predate the stricter popup validator. R2 keys use a generated ID.
        !base?.trim() ||
        !/^[a-zA-Z0-9_. (),-]+$/.test(base) ||
        !["webm", "wav"].includes(format) ||
        !Number.isSafeInteger(size) ||
        size < 44 ||
        !row.created_at ||
        !row.updated_at ||
        names.has(logical)
      ) {
        problems.push(row.name)
      }
      names.add(logical)
      if (Number.isSafeInteger(size) && size >= 0) {
        bytes += size
        largest = Math.max(size, largest)
        count(owners, row.matches === 1 ? owner : "unknown", size)
        count(formats, ["webm", "wav"].includes(format) ? format : "other", size)
      }
      items.push({ ...row, owner, base, format, bytes: size })
    }
    if (page.length < limit) break
  }
  if (keepVersion && !retained)
    throw Error("The retained file changed, disappeared or acquired an owner")
  const [db] = await query("select pg_database_size(current_database())::text as bytes", [])
  const buckets = await query(
    "select bucket_id,sum((metadata->>'size')::bigint)::text as bytes from storage.objects group by bucket_id",
    [],
  )
  return {
    items,
    retained,
    problems,
    markers,
    owners,
    formats,
    count: items.length,
    bytes,
    largest,
    buckets,
    databaseBytes: Number(db.bytes),
    estimatedMetadataBytes: items.length * 2048,
    initialCopy: { sourceEgressBytes: bytes, classA: items.length, classB: items.length * 2 },
  }
}

export function connect() {
  if (!process.env.LIBRARY_DATABASE_URL) throw Error("Set LIBRARY_DATABASE_URL")
  return postgres(process.env.LIBRARY_DATABASE_URL, {
    ssl: databaseSsl(process.env.LIBRARY_DATABASE_CA),
    max: 1,
    prepare: false,
  })
}
export async function snapshot(sql) {
  return sql.begin("isolation level repeatable read read only", (tx) =>
    reviewedInventory((q, args) => tx.unsafe(q, args), process.env.LIBRARY_RETAIN_MANIFEST),
  )
}
export async function report(path, data) {
  if (!path?.endsWith(".private.json")) throw Error("Use a new .private.json report file")
  await writeFile(path, JSON.stringify(data, null, 2), { mode: 0o600, flag: "wx" })
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const sql = connect()
  try {
    const result = await snapshot(sql)
    await report(process.argv[2], result)
    if (result.problems.length) process.exitCode = 2
  } finally {
    await sql.end()
  }
}
