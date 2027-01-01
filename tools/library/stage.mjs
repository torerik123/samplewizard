// Object-only staging. There is no connection to the production database in this module.
// The caller supplies read-only snapshots and a bucket-scoped object adapter.
import { PGlite } from "@electric-sql/pglite"
import { createHash } from "node:crypto"
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { checkSelection, report, retainedVersion } from "./inventory.mjs"
import { copy } from "./copy.mjs"

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex")
const ensure = (condition, reason) => {
  if (!condition) throw Error(reason)
}

function validate(plan, source) {
  ensure(
    /^[a-f0-9]{64}$/.test(plan?.selection) && /^[a-f0-9]{64}$/.test(plan?.version),
    "Missing review",
  )
  checkSelection(source, plan.selection)
  ensure(
    source.retained?.version === plan.version && source.retained.bytes === plan.bytes,
    "Retained object changed",
  )
  ensure(
    plan.count > 0 && source.items.length === plan.count && source.bytes === plan.copyBytes,
    "Wrong source totals",
  )
  for (const row of source.items) {
    ensure(
      row.format === "wav" &&
        row.name === row.owner + "/" + row.base + ".wav" &&
        Number(row.size) === row.bytes,
      "Unreviewed format or owner",
    )
    ensure(retainedVersion(row) !== plan.version, "Retained object in selection")
  }
  return source
}

async function privatePath(path, directory = false) {
  const info = await lstat(path)
  ensure(
    (directory ? info.isDirectory() : info.isFile()) &&
      info.uid === process.getuid() &&
      (info.mode & 0o077) === 0,
    "Check backup owner and permissions",
  )
  return path
}

// New directories and exclusive creates keep earlier recovery copies intact.
export async function archiveSource({
  dir,
  plan,
  snapshot,
  owners,
  download,
  progress = () => {},
}) {
  const source = validate(plan, await snapshot())
  const accounts = await owners(source)
  const ids = new Set(accounts.map((a) => a.user_id))
  ensure(
    accounts.length === ids.size &&
      ids.size === new Set(source.items.map((r) => r.owner)).size &&
      source.items.every((r) => ids.has(r.owner)),
    "Owner backup incomplete",
  )
  await mkdir(dir, { mode: 0o700 })
  await privatePath(dir, true)
  const files = Object.create(null)
  let next = 0,
    complete = 0,
    failure
  async function worker() {
    while (!failure && next < source.items.length) {
      const row = source.items[next++]
      try {
        const id = retainedVersion(row)
        const bytes = Buffer.from(await download(row))
        ensure(bytes.length === row.bytes, "Backup byte count mismatch")
        const path = join(dir, id + ".wav")
        await writeFile(path, bytes, { mode: 0o600, flag: "wx", flush: true })
        const hash = sha(bytes)
        ensure(sha(await readFile(await privatePath(path))) === hash, "Backup readback failed")
        files[id] = hash
        progress(++complete)
      } catch (e) {
        failure ??= e
      }
    }
  }
  await Promise.all(Array.from({ length: 3 }, worker))
  if (failure) throw failure
  validate(plan, await snapshot())
  ensure(Object.keys(files).length === plan.count, "Missing backed-up files")
  const path = join(dir, "backup.private.json")
  const data = { savedAt: new Date().toISOString(), plan, items: source.items, accounts, files }
  await report(path, data)
  const payload = await readFile(await privatePath(path))
  ensure(payload.toString() === JSON.stringify(data, null, 2), "Backup manifest mismatch")
  return sha(payload)
}

// Restore the selected ownership and settings data into a throwaway, offline Postgres.
// The original bucket and public.files never receive writes here.
export async function openArchive({ dir, plan, checksum }) {
  await privatePath(dir, true)
  const payload = await readFile(await privatePath(join(dir, "backup.private.json")))
  ensure(sha(payload) === checksum, "Archive checksum mismatch")
  const data = JSON.parse(payload)
  ensure(isDeepStrictEqual(data.plan, plan) && data.items.length === plan.count, "Wrong archive")
  checkSelection({ items: data.items, problems: [] }, plan.selection)
  const db = new PGlite()
  const close = () => db.close()
  try {
    await db.exec(`
      create schema auth;
      create function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
      create role anon; create role authenticated;
      create table public.emails(user_id uuid primary key,user_email text unique,settings jsonb);
      create table public.files(file_id bigint generated always as identity primary key,filename text not null,
        file_url text not null,created_at timestamptz default now(),uploaded_by uuid references public.emails);`)
    await db.exec(
      await readFile(
        new URL("../../supabase/migrations/202612310001_library.sql", import.meta.url),
        "utf8",
      ),
    )
    await db.query(
      "insert into emails select * from jsonb_populate_recordset(null::emails,$1::jsonb)",
      [JSON.stringify(data.accounts)],
    )
    const restored = await db.query("select user_id,user_email,settings from emails")
    const ids = new Map(restored.rows.map((row) => [row.user_id, row]))
    ensure(
      ids.size === data.accounts.length &&
        data.accounts.every((a) => isDeepStrictEqual(a, ids.get(a.user_id))),
      "Restored settings differ",
    )
    const read = async (row) => {
      const id = retainedVersion(row)
      ensure(ids.has(row.owner) && data.files[id], "Missing archive entry")
      const bytes = await readFile(await privatePath(join(dir, id + ".wav")))
      ensure(bytes.length === row.bytes && sha(bytes) === data.files[id], "Archive audio mismatch")
      return bytes
    }
    // Complete recovery check before the first possible PUT, including files late in the archive.
    for (const row of data.items) await read(row)
    const transaction = (fn) =>
      db.transaction((tx) => fn(async (q, args = []) => (await tx.query(q, args)).rows))
    return { close, read, transaction, matches: (row) => data.files[retainedVersion(row)], plan }
  } catch (e) {
    await close()
    throw e
  }
}

export async function stageObjects({
  archive,
  snapshot,
  bucket,
  storage,
  download,
  verifyOnly = true,
  log,
  progress = () => {},
}) {
  ensure(
    typeof verifyOnly === "boolean" && /^[a-z0-9-]{3,63}$/.test(bucket),
    "Invalid staging mode",
  )
  ensure(
    !verifyOnly || typeof download === "function",
    "Verification requires an independent source read",
  )
  let count = 0
  Object.assign(log, {
    bucket,
    scope: "objects-only",
    verifyOnly,
    selection: archive.plan.selection,
  })
  await copy({
    snapshot: async () => validate(archive.plan, await snapshot()),
    transaction: archive.transaction,
    storage: {
      request: (key, init) => {
        ensure(
          init.method === "GET" ||
            (!verifyOnly && init.method === "PUT" && init.headers["If-None-Match"] === "*"),
          "Disallowed storage operation",
        )
        return storage.request(key, init)
      },
    },
    download: async (row) => {
      const bytes = verifyOnly ? await download(row) : await archive.read(row)
      ensure(archive.matches(row) === sha(bytes), "Source differs from backup")
      progress(++count)
      return bytes
    },
    log,
    bucket,
    verifyOnly,
    concurrency: 3,
  })
}

// Connect a separately verified object-only copy to the catalog. The importer can
// only read objects. A missing object must be reviewed, never recreated from backup.
export async function importStaged({
  archive,
  proof,
  snapshot,
  bucket,
  storage,
  transaction,
  log,
  verifyOnly = true,
  progress = () => {},
}) {
  const { plan } = archive
  ensure(
    proof !== log &&
      proof.scope === "objects-only" &&
      proof.complete === true &&
      proof.verifyOnly === true &&
      proof.bucket === bucket &&
      proof.selection === plan.selection &&
      proof.retained?.version === plan.version &&
      proof.verified.length === plan.count &&
      !proof.problems.length &&
      !proof.unresolved.length &&
      !proof.stale.length &&
      typeof verifyOnly === "boolean",
    "Require matching independent object verification",
  )
  Object.assign(log, { scope: "metadata", bucket, verifyOnly, selection: plan.selection })
  let count = 0
  await copy({
    bucket,
    log,
    verifyOnly,
    concurrency: 3,
    snapshot: async () => validate(plan, await snapshot()),
    transaction,
    download: archive.read,
    storage: {
      async request(key, init) {
        ensure(init.method === "GET", "Missing staged object")
        const response = await storage.request(key, init)
        if (response.ok) progress(++count)
        return response
      },
    },
    expectedManifest: proof.verified,
  })
}
