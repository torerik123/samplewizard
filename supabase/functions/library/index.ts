import postgres from "postgres"
import { libraryBucket } from "./r2.mjs"
import { access, subject, LibraryError } from "./session.mjs"
import { run } from "./actions.mjs"
import { databaseSsl } from "./ssl.mjs"

const env = Deno.env.toObject()
const mode = env.LIBRARY_MODE || "legacy"
const limit = (name: string, fallback = 0) => {
  const n = Number(env[name])
  return Number.isSafeInteger(n) && n > 0 ? n : fallback
}
const limits = {
  save: env.LIBRARY_SAVES === "on",
  file: limit("LIBRARY_FILE_BYTES"),
  owner: limit("LIBRARY_USER_BYTES"),
  total: limit("LIBRARY_TOTAL_BYTES"),
}
if (mode === "r2" && !env.LIBRARY_DATABASE_URL) throw Error("Library database URL required")
const db =
  mode === "r2"
    ? postgres(env.LIBRARY_DATABASE_URL, {
        prepare: false,
        max: 2,
        ssl: databaseSsl(env.LIBRARY_DATABASE_CA),
        idle_timeout: 10,
      })
    : null
const storage = mode === "r2" ? libraryBucket(env) : null
const queryFor =
  (client: postgres.Sql | postgres.TransactionSql) =>
  (sql: string, values: postgres.ParameterOrJSON<never>[] = []) =>
    client.unsafe(sql, values)
Deno.serve(async (req) => {
  const headers = {
    "Access-Control-Allow-Origin": env.LIBRARY_ORIGIN,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "authorization,apikey,content-type",
    "Cache-Control": "no-store",
  }
  const reply = (data: unknown, status = 200) => Response.json(data, { status, headers })
  if (!env.LIBRARY_ORIGIN || req.headers.get("origin") !== env.LIBRARY_ORIGIN) return reply({}, 403)
  if (req.method === "OPTIONS") return new Response(null, { headers })
  if (req.method !== "POST") return reply({}, 405)
  try {
    const input = await req.json()
    if (input.action === "mode") return reply({ mode })
    if (!db || !storage) return reply({ error: "Library unavailable during migration" }, 503)
    const email = await subject(req.headers.get("authorization"), env)
    const query = queryFor(db)
    const owner = await access(query, email, limit("LIBRARY_REQUESTS", 60))
    if (input.owner !== owner) return reply({ error: "Account changed" }, 403)
    const transaction = (fn: (query: ReturnType<typeof queryFor>) => Promise<unknown>) =>
      db.begin((tx) => fn(queryFor(tx)))
    return reply(
      await run({ query, transaction, storage, limits, bucket: storage.name }, owner, input),
    )
  } catch (e) {
    if (e instanceof LibraryError) return reply({ error: e.message }, e.status)
    return reply({ error: "Library unavailable. Try again later." }, 503)
  }
})
