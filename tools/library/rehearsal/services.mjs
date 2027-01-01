// Never accept a configured project or credential. All endpoints come from this run's loopback ports.
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { readFile } from "node:fs/promises"
import { spawnSync } from "node:child_process"
import { setTimeout as sleep } from "node:timers/promises"
import postgres from "postgres"
import { AwsClient } from "aws4fetch"
import { createJWT } from "../../../supabase/functions/sign-jwt/jwt.js"
import { downloadSource } from "../source.mjs"
import { inventory } from "../inventory.mjs"

function docker(args, env = {}, input) {
  const result = spawnSync("docker", args, {
    env: { ...process.env, ...env },
    input,
    maxBuffer: 16e6,
  })
  if (result.status !== 0)
    throw Error("Local docker " + args[0] + " failed: " + result.stderr.toString().slice(0, 200))
  return result.stdout
}
const cmd = (...args) => docker(args).toString().trim()
async function ready(check, message) {
  for (let i = 0; i < 90; i++) {
    try {
      if (await check()) return
    } catch {}
    await sleep(300)
  }
  throw Error(message)
}

export async function services() {
  assert.match(
    process.env.DOCKER_HOST || cmd("context", "inspect", "--format", "{{.Endpoints.docker.Host}}"),
    /^unix:\/\//,
  )
  const containers = []
  const dbs = []
  const close = async () => {
    for (const db of dbs) await db.end({ timeout: 2 })
    for (const id of containers.reverse()) cmd("stop", "-t", "2", id)
  }
  const run = (args, env) => {
    const flags = Object.keys(env).flatMap((key) => ["-e", key])
    const id = docker(["run", "--rm", "-d", ...flags, ...args], env)
      .toString()
      .trim()
    assert.match(id, /^[a-f0-9]{64}$/)
    containers.push(id)
    return id
  }
  const secret = () => randomBytes(32).toString("hex")
  try {
    const password = secret()
    const pg = run(
      [
        "--tmpfs",
        "/var/lib/postgresql/data",
        ...[5432, 5000, 9000].flatMap((port) => ["-p", "127.0.0.1::" + port]),
        "postgres:15-alpine",
      ],
      { POSTGRES_PASSWORD: password },
    )
    const port = (p) => {
      const address = cmd("port", pg, String(p))
      assert.match(address, /^127\.0\.0\.1:\d+$/)
      return Number(address.split(":")[1])
    }
    const source = "http://127.0.0.1:" + port(5000)
    const destination = "http://127.0.0.1:" + port(9000)
    const connect = (database = "postgres") => {
      const db = postgres({
        host: "127.0.0.1",
        port: port(5432),
        user: "postgres",
        password,
        database,
        max: 1,
        prepare: false,
        ssl: false,
        onnotice: () => {},
      })
      dbs.push(db)
      return db
    }
    await ready(
      () =>
        cmd("exec", pg, "pg_isready", "-h", "127.0.0.1", "-U", "postgres").includes(
          "accepting connections",
        ),
      "PostgreSQL unavailable",
    )
    const db = connect()
    const auth = `create schema auth;
      create function auth.jwt() returns jsonb language sql stable as $$
      select current_setting('request.jwt.claims',true)::jsonb $$;`
    await db.unsafe(auth)
    const jwt = secret()
    const sign = (claims) =>
      createJWT({ exp: Math.floor(Date.now() / 1000) + 3600, ...claims }, jwt)
    const admin = await sign({ role: "service_role" })
    const anon = await sign({ role: "anon" })
    const network = ["--network", "container:" + pg]
    run([...network, "--tmpfs", "/var/lib/storage:mode=1777", "supabase/storage-api:v1.112.8"], {
      ANON_KEY: anon,
      SERVICE_KEY: admin,
      AUTH_JWT_SECRET: jwt,
      REGION: "local",
      TENANT_ID: "stub",
      DB_SUPER_USER: "postgres",
      DB_INSTALL_ROLES: "true",
      DATABASE_URL: "postgres://postgres:" + password + "@127.0.0.1:5432/postgres",
      FILE_SIZE_LIMIT: "52428800",
      STORAGE_BACKEND: "file",
      FILE_STORAGE_BACKEND_PATH: "/var/lib/storage",
      UPLOAD_SIGNED_URL_EXPIRATION_TIME: "5",
      GLOBAL_S3_BUCKET: "stub",
      STORAGE_PUBLIC_URL: source,
      ENABLE_IMAGE_TRANSFORMATION: "false",
    })
    const accessKeyId = randomBytes(12).toString("hex")
    const secretAccessKey = secret()
    run(
      [
        ...network,
        "--tmpfs",
        "/data:mode=1777",
        "--tmpfs",
        "/logs:mode=1777",
        "rustfs/rustfs@sha256:2b7ab5b97481d4670de29826b09999ec809ad94e1825cec39642023477742620",
        "/data",
      ],
      {
        RUSTFS_ACCESS_KEY: accessKeyId,
        RUSTFS_SECRET_KEY: secretAccessKey,
        RUSTFS_CONSOLE_ENABLE: "false",
      },
    )
    await ready(async () => (await fetch(source + "/status")).ok, "Storage API unavailable")
    const client = new AwsClient({
      accessKeyId,
      secretAccessKey,
      region: "us-east-1",
      service: "s3",
      retries: 0,
    })
    const bucket = "samplewizard-test-cutover"
    const base = destination + "/" + bucket
    await ready(async () => (await client.fetch(destination + "/")).ok, "S3 unavailable")
    const created = await client.fetch(base, { method: "PUT" })
    assert.ok(created.ok, "Bucket creation returned " + created.status)
    const storage = {
      request: (key, init) => client.fetch(base + "/" + key, init),
      sign: async (key, upload) =>
        (
          await client.sign(base + "/" + key, {
            method: upload ? "PUT" : "GET",
            aws: { signQuery: true },
          })
        ).url,
      verify: async (row) => {
        const r = await storage.request(row.object_key, {
          method: "GET",
          headers: { Range: "bytes=0-43" },
        })
        const head = Buffer.from(await r.arrayBuffer())
        return (
          r.status === 206 &&
          r.headers.get("content-range") === "bytes 0-43/" + row.bytes &&
          (row.format === "wav"
            ? head.toString("ascii", 0, 4) === "RIFF"
            : head.toString("hex", 0, 4) === "1a45dfa3")
        )
      },
    }
    async function recoveryStore(target) {
      const isolated = base + "-" + target
      assert.ok((await client.fetch(isolated, { method: "PUT" })).ok)
      return {
        request: (key, init) => client.fetch(isolated + "/" + key, init),
        sign: async (key) =>
          (await client.sign(isolated + "/" + key, { aws: { signQuery: true } })).url,
      }
    }
    const dump = () =>
      docker([
        "exec",
        pg,
        "pg_dump",
        "-U",
        "postgres",
        "-Fc",
        "-n",
        "public",
        "-n",
        "library_private",
        "postgres",
      ])
    const restore = async (image, name) => {
      assert.match(name, /^restore[a-z]+$/)
      cmd("exec", pg, "createdb", "-U", "postgres", name)
      const other = connect(name)
      // pg_dump includes CREATE SCHEMA public. Remove only the empty default in this brand new DB.
      await other.unsafe("drop schema public restrict;" + auth)
      docker(
        ["exec", "-i", pg, "pg_restore", "-U", "postgres", "--exit-on-error", "-d", name],
        {},
        image,
      )
      return other
    }
    const legacy = (token, path, init = {}) =>
      fetch(source + path, {
        ...init,
        redirect: "error",
        headers: { ...init.headers, Authorization: "Bearer " + token, apikey: anon },
      })
    const result = await legacy(admin, "/bucket", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "uploaded_files", name: "uploaded_files", public: false }),
    })
    assert.ok(result.ok, "Source bucket creation returned " + result.status)
    await db.unsafe(`
      create table public.emails(user_id uuid primary key default gen_random_uuid(), user_email text unique, settings jsonb);
      create table public.files(file_id bigint generated always as identity primary key, filename text not null,
        file_url text not null, created_at timestamptz default now(), uploaded_by uuid references public.emails);
      grant usage on schema auth to anon,authenticated;
      grant select on public.emails to anon,authenticated;
      create policy fixture_access on storage.objects for all to anon,authenticated
        using(bucket_id='uploaded_files' and split_part(name,'/',1) in
          (select user_id::text from public.emails where user_email=auth.jwt()->>'email'));
    `)
    await db.unsafe(await readFile("supabase/migrations/202612310001_library.sql", "utf8"))
    const bind =
      (tx) =>
      (query, args = []) =>
        tx.unsafe(query, args)
    const context = {
      query: bind(db),
      transaction: (fn) => db.begin((tx) => fn(bind(tx))),
      storage,
      bucket,
      limits: { save: true, owner: 10e6, total: 20e6, file: 1e6 },
    }
    const scan = (held) =>
      db.begin("isolation level repeatable read read only", (tx) => inventory(bind(tx), 47, held))
    const env = { SUPABASE_URL: "https://fixture.test", SUPABASE_SERVICE_ROLE_KEY: admin }
    const download = async (row) =>
      Buffer.from(
        await downloadSource(row, env, (url, init) => {
          assert.equal(url.origin, env.SUPABASE_URL)
          assert.ok(url.pathname.startsWith("/storage/v1/"))
          assert.ok(url.searchParams.has("cacheNonce"))
          return fetch(source + url.pathname.slice("/storage/v1".length) + url.search, init)
        }),
      )
    return {
      db,
      storage,
      source,
      destination,
      admin,
      anon,
      sign,
      bucket,
      legacy,
      dump,
      restore,
      recoveryStore,
      context,
      scan,
      download,
      close,
    }
  } catch (e) {
    await close()
    throw e
  }
}
