// Optional integration fixture. Only use a new, local, in-memory PostgreSQL instance.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { readFile } from "node:fs/promises"
import { setTimeout as wait } from "node:timers/promises"
import postgres from "postgres"
import { fixture } from "./db.mjs"
import { createJWT } from "../../supabase/functions/sign-jwt/jwt.js"
import { subject } from "../../supabase/functions/library/session.mjs"

const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim()
async function ready(check) {
  for (let i = 0; i < 80; i++) {
    try {
      if (await check()) return
    } catch (error) {
      if (i === 79) throw error
    }
    await wait(250)
  }
  throw Error("Local test services did not become ready")
}

export async function postgrestFixture() {
  const daemon = process.env.DOCKER_HOST || docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}")
  assert.match(daemon, /^unix:\/\//, "Use a local Docker engine")
  const host = "127.0.0.1"
  const password = randomBytes(24).toString("hex")
  const secret = randomBytes(32).toString("hex")
  const containers = []
  let sql
  const close = async () => {
    await sql?.end({ timeout: 2 })
    for (const id of containers.reverse()) docker("stop", "-t", "3", id)
  }
  try {
    const server = docker("run", "--rm", "-d", "--tmpfs", "/var/lib/postgresql/data",
      "-p", host + "::5432", "-p", host + "::3000", "-e", "POSTGRES_PASSWORD=" + password,
      "postgres:15-alpine")
    containers.push(server)
    const address = (port) => {
      const value = docker("port", server, String(port))
      assert.match(value, /^127\.0\.0\.1:\d+$/)
      return value
    }
    const endpoint = "http://" + address(3000)
    await ready(() => docker("exec", server, "pg_isready", "-h", host, "-U", "postgres").includes("accepting connections"))
    sql = postgres({
      host, port: Number(address(5432).split(":")[1]), user: "postgres", password,
      database: "postgres", max: 1, prepare: false, ssl: false, connect_timeout: 2,
      onnotice: () => {},
    })
    const bind = (tx) => ({
      query: async (text, params) => ({ rows: await tx.unsafe(text, params) }),
    })
    const ctx = await fixture({
      ...bind(sql), exec: (text) => sql.unsafe(text),
      transaction: (fn) => sql.begin((tx) => fn(bind(tx))), close,
    })
    // An existing permissive policy must not expose R2 rows to a client.
    await sql.unsafe(`
      grant usage on schema auth to anon;
      grant select on public.files to anon;
      create policy legacy on public.files for select to anon using(true);
      alter table public.emails enable row level security;
    `)
    await sql.unsafe(await readFile("tools/library/policies/backend.sql", "utf8"))
    await sql.unsafe(await readFile("tools/library/policies/import.sql", "utf8"))
    await sql`set role library_backend`
    // Only the synthetic importer can add completed imports. Runtime queries use the deployment role.
    const importTransaction = (fn) => ctx.transaction(async (query) => {
      await query("set local role library_import")
      return fn(query)
    })
    containers.push(docker("run", "--rm", "-d", "--network", "container:" + server,
      "-e", "PGRST_DB_URI=postgres://postgres:" + password + "@127.0.0.1:5432/postgres",
      "-e", "PGRST_DB_ANON_ROLE=anon", "-e", "PGRST_JWT_SECRET=" + secret,
      "postgrest/postgrest:v12.2.12"))
    await ready(async () => (await fetch(endpoint + "/files?limit=0")).ok)
    const token = (email) => createJWT({ email }, secret)
    // The local PostgREST container has no Supabase API gateway path prefix.
    const identify = (bearer) => subject(bearer, { SUPABASE_URL: endpoint, SUPABASE_ANON_KEY: "fixture" },
      (url, init) => fetch(url.replace("/rest/v1/", "/"), init))
    const first = "Bearer " + await token("one@example.test")
    assert.equal(await identify(first), "one@example.test")
    await assert.rejects(identify("Bearer invalid"), { status: 401 })
    const checkVisibility = async (expectedCount) => {
      const result = await fetch(endpoint + "/files?select=file_id", {headers: {Authorization: first}})
      assert.equal(result.status, 200)
      assert.deepEqual(await result.json(), [])
      const [row] = await ctx.query("select count(*)::int as n from public.files where r2_state='ready'")
      assert.equal(row.n, expectedCount)
    }
    return { ...ctx, importTransaction, token, identify, checkVisibility }
  } catch (error) {
    await close()
    throw error
  }
}
